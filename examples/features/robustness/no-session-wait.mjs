// A host draws the moment it is tracked. This one is tracked before its tab's link is started,
// so there is no connection, no actor and no data yet: it draws the doc's own state, and draws
// again as the state moves on. Nothing in the draw asks whether anyone is logged in.
import { Doc } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="line"></p>
    <p class="muted">states drawn: <output id="states"></output> · store.agent: <output id="agent"></output></p>
    <div class="row"><button id="start">Start the link</button></div>`;
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Sow carrots' } }] });
  world.slow(150);                                    // a hub slow enough to see the steps
  const ann = world.tab('ann', { start: false });

  const line = stage.querySelector('#line');
  const states = [];
  const view = track(line, () => {
    const todo = ann.store.doc('todo', 't1');
    if (states.at(-1) !== todo.state) states.push(todo.state);
    stage.querySelector('#states').textContent = states.join(' → ');
    stage.querySelector('#agent').textContent = String(ann.store.agent);
    line.textContent = todo.data ? todo.data.name : `(${todo.state})`;
  });
  stage.querySelector('#start').onclick = () => ann.link.start();
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep }) {
  const first = `${text('#line')} | ${text('#states')} | ${text('#agent')}`;   // read at once, no wait
  await sleep(300);
  const still = text('#line');
  click('#start');
  await until(() => text('#line') === 'Sow carrots', 'the todo drawn');
  const saw = { first, still, states: text('#states') };
  const ok = first === '(initiating) | initiating | null' && still === '(initiating)' && saw.states === 'initiating → loading → normal';
  return { ok, ...saw };
}
