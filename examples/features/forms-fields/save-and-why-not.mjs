// Save, Discard, and the reason a save cannot run. The Save button asks two things: is anything
// staged (doc.doc_new), and may an action run on this doc now (can_act).
import { Doc, can_act } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div id="box">
      <p>shown data: <output id="shown"></output></p>
      <p class="row"><label>Name <input id="name"></label> <label>Note <input id="note"></label></p>
      <p class="row"><button id="save">Save</button> <button id="discard">Discard</button>
        <output class="muted" id="why"></output></p>
    </div>
    <p class="row"><button id="lock">The source locks it</button> <button id="unlock">The source unlocks it</button></p>`;
  const $ = (selector) => stage.querySelector(selector);
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk', note: '2 litres' } }] });
  const ann = world.tab('ann');
  const todo = () => ann.store.doc('todo', 't1');

  const view = track($('#box'), () => {
    const [data] = need(todo().data);
    const staged = todo().doc_new;
    $('#shown').textContent = `${data.name} (${data.note})`;
    // A field shows its staged value while there is one, and the doc's data otherwise.
    for (const field of ['name', 'note']) {
      const value = { ...data, ...staged }[field];
      if ($(`#${field}`).value !== value) $(`#${field}`).value = value;
    }
    // can_act gives '' or the reason no action may run on the doc now. It knows nothing of
    // staging, so "nothing staged" is this page's own line, from doc_new.
    const why = can_act(todo()) || (staged ? '' : 'nothing staged');
    $('#save').disabled = Boolean(why);
    $('#discard').disabled = !staged;
    $('#why').textContent = why;
  });

  for (const field of ['name', 'note']) $(`#${field}`).oninput = () => todo().stage({ [field]: $(`#${field}`).value });
  $('#save').onclick = () => todo().save();
  $('#discard').onclick = () => todo().unstage();          // drops doc_new; the draw refills the fields
  const lock = (value) => world.source.commit([{ kind: 'todo', key: 't1', lock: value }]);
  $('#lock').onclick = () => lock({ why: 'being audited' });
  $('#unlock').onclick = () => lock(null);
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, until }) {
  const $ = (selector) => stage.querySelector(selector);
  const see = () => ({ shown: text('#shown'), name: $('#name').value, note: $('#note').value, why: text('#why'), save_off: $('#save').disabled, discard_off: $('#discard').disabled });
  await until(() => text('#shown') === 'Buy milk (2 litres)', 'the todo drawn');
  const first = see();
  type('#name', 'Buy oat milk');
  await until(() => !$('#save').disabled, 'Save enabled');
  const typed = see();
  click('#discard');
  await until(() => $('#name').value === 'Buy milk', 'the field back at the shown name');
  const discarded = see();
  type('#note', '1 litre');
  click('#lock');
  await until(() => text('#why') === 'being audited', 'the lock reason');
  const locked = see();
  click('#unlock');
  await until(() => !$('#save').disabled, 'Save enabled again');
  click('#save');
  await until(() => text('#shown') === 'Buy milk (1 litre)', 'the save shown');
  await until(() => text('#why') === 'nothing staged', 'the staged copy dropped');
  const saved = see();
  const ok = first.why === 'nothing staged' && first.save_off && first.discard_off
    && typed.why === '' && typed.shown === 'Buy milk (2 litres)' && !typed.discard_off
    && discarded.why === 'nothing staged' && discarded.save_off
    && locked.save_off && locked.note === '1 litre' && !locked.discard_off
    && saved.save_off && saved.note === '1 litre';
  return { ok, first, typed, discarded, locked, saved };
}
