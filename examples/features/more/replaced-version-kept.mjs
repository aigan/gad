// The three versions of one doc, as ann holds them: doc_old (the version she last accepted),
// doc_db (the confirmed one, which `data` shows) and doc_new (what she staged and has not saved).
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="rename">bo renames it</button><button id="stage">ann stages a name</button>
      <button id="ack">ann acknowledges</button></div>
    <table><tr><th>doc_old</th><th>doc_db</th><th>doc_new</th><th>state</th></tr>
      <tr id="ann"><td id="old"></td><td id="db"></td><td id="new"></td><td id="state"></td></tr></table>
    <p class="muted" id="bo"></p>`;
  const $ = (selector) => stage.querySelector(selector);
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk' } }] });
  const ann = world.tab('ann');
  const bo = world.tab('bo');
  const todo = (tab) => tab.store.doc('todo', 't1');

  // Each version is a frozen plain object, or undefined when the doc has none.
  const name = (version) => version?.name ?? '—';
  const view = track($('#ann'), () => {
    need(todo(ann).data);
    $('#old').textContent = name(todo(ann).doc_old);
    $('#db').textContent = name(todo(ann).doc_db);
    $('#new').textContent = name(todo(ann).doc_new);
    $('#state').textContent = todo(ann).state;
  });
  $('#stage').onclick = () => todo(ann).stage({ name: 'Buy oat milk' });   // staged only: nothing is sent
  $('#ack').onclick = () => todo(ann).acknowledge();

  let renames = 0;
  const bo_view = track($('#bo'), (p) => { p.textContent = `bo sees: ${todo(bo).data?.name ?? '…'}`; });
  $('#rename').onclick = () => todo(bo).action('set', { name: `Buy milk (bo ${++renames})` }, { queue: true });

  return () => { view.disconnect(); bo_view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const see = () => ['#old', '#db', '#new', '#state'].map((id) => text(id)).join(' | ');
  const steps = [];
  const step = async (want) => { await until(() => see() === want, `${want} (saw ${see()})`); steps.push(see()); };
  await step('— | Buy milk | — | normal');
  await until(() => text('#bo') === 'bo sees: Buy milk', 'bo reading the todo');
  click('#rename');
  await step('Buy milk | Buy milk (bo 1) | — | changed');
  click('#rename');                                  // not acknowledged yet: doc_old stays
  await step('Buy milk | Buy milk (bo 2) | — | changed');
  click('#stage');
  await step('Buy milk | Buy milk (bo 2) | Buy oat milk | changed');
  click('#ack');
  await step('Buy milk | Buy milk (bo 2) | Buy oat milk | normal');
  click('#rename');                                  // acknowledged: doc_old moves to the version this one replaced
  await step('Buy milk (bo 2) | Buy milk (bo 3) | Buy oat milk | changed');
  return { ok: true, steps };
}
