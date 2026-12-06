// Expected or unexpected is decided per agent. A store's agent is the actor its link connected
// as; a change made by that agent shows, and a change made by any other agent is a surprise.
// Ann has two tabs here, so both of her stores have the agent user:ann.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  const panel = (id, title) => `<section class="tab" id="${id}"><h4>${title}</h4>
    <p class="value todo"></p>
    <p class="muted">store.agent: <output class="agent"></output><br>last change by: <output class="by"></output><br>
      state: <output class="state"></output></p>
    <div class="row"><button class="toggle">Toggle done here</button><button class="ack">Acknowledge</button></div>
  </section>`;
  stage.innerHTML = `<div class="tabs">${panel('ann1', 'ann, tab 1')}${panel('ann2', 'ann, tab 2')}${panel('bo', 'bo')}</div>`;
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Call mom', done: false } }] });

  const views = [['ann1', 'user:ann'], ['ann2', 'user:ann'], ['bo', 'user:bo']].map(([id, actor]) => {
    const { store, link } = world.tab(id, { actor });   // two tabs, one actor: one agent
    const box = stage.querySelector(`#${id}`);
    const todo = () => store.doc('todo', 't1');
    box.querySelector('.toggle').onclick = () => todo().action('set', { done: !todo().data.done }, { queue: true });
    box.querySelector('.ack').onclick = () => todo().acknowledge();
    return track(box.querySelector('.todo'), (line) => {
      const [data] = need(todo().data);
      line.textContent = `${data.done ? '☑' : '☐'} ${data.name}`;
      box.querySelector('.agent').textContent = store.agent;
      box.querySelector('.by').textContent = link.model(todo()).by ?? '–';   // who the hub says made it
      box.querySelector('.state').textContent = todo().state;                // changed = an unaccepted surprise
      box.querySelector('.ack').disabled = todo().acknowledged;
    });
  });
  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const see = (id) => ['.todo', '.agent', '.by', '.state'].map((part) => text(`#${id} ${part}`)).join(' | ');
  const wait = (id, want) => until(() => see(id) === want, `${id}: ${want}`);
  for (const id of ['ann1', 'ann2']) await wait(id, '☐ Call mom | user:ann | – | normal');
  await wait('bo', '☐ Call mom | user:bo | – | normal');
  click('#ann2 .toggle');                                  // ann's other tab
  await wait('ann1', '☑ Call mom | user:ann | user:ann | normal');
  await wait('ann2', '☑ Call mom | user:ann | user:ann | normal');
  await wait('bo', '☑ Call mom | user:bo | user:ann | changed');
  click('#bo .ack');
  await wait('bo', '☑ Call mom | user:bo | user:ann | normal');
  click('#bo .toggle');                                    // another agent
  await wait('ann1', '☐ Call mom | user:ann | user:bo | changed');
  await wait('ann2', '☐ Call mom | user:ann | user:bo | changed');
  await wait('bo', '☐ Call mom | user:bo | user:bo | normal');
  return { ok: true, ann1: see('ann1'), ann2: see('ann2'), bo: see('bo') };
}
