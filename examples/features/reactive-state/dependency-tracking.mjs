// Automatic dependency tracking: two cards, each drawn from one todo. Nothing says which card
// depends on which todo; each draw is run again when a doc it read changes, and only then.
import { Doc } from '../../../gad/doc.mjs';
import { track, need, settled } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc {
  static kind = 'todo';
  // A computed value records what it reads too: a draw that reads `label` has read the data.
  static computed = { label() { return this.data && `${this.data.done ? '☑' : '☐'} ${this.data.name}`; } };
}

export default function demo(stage) {
  stage.innerHTML = `
    <p>Card A: <strong id="a"></strong> <span class="muted">draws: <output id="a-draws">0</output></span></p>
    <p>Card B: <strong id="b"></strong> <span class="muted">draws: <output id="b-draws">0</output></span></p>
    <div class="row"><button id="rename">The source renames todo A</button>
      <button id="tick">The source ticks todo B</button></div>`;
  const world = make_world({ kinds: [Todo], docs: [
    { kind: 'todo', key: 'a', data: { name: 'Buy milk', done: false } },
    { kind: 'todo', key: 'b', data: { name: 'Walk the dog', done: false } },
  ] });
  const { store } = world.tab('ann');

  const card = (key) => {
    const host = stage.querySelector(`#${key}`);
    let draws = 0;
    return track(host, () => {
      const [label] = need(store.doc('todo', key).label);   // waits until the todo has arrived
      host.textContent = label;
      stage.querySelector(`#${key}-draws`).textContent = ++draws;
    });
  };
  const cards = [card('a'), card('b')];

  // The source changes one doc. No code here knows which card shows it.
  let n = 1;
  stage.querySelector('#rename').onclick = () => world.source.commit([{ kind: 'todo', key: 'a', patch: { name: `Buy milk, ${++n} litres` } }]);
  stage.querySelector('#tick').onclick = () => world.source.commit([{ kind: 'todo', key: 'b', patch: { done: true } }]);

  return () => { for (const view of cards) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const draws = () => `${text('#a-draws')}/${text('#b-draws')}`;
  await until(() => text('#a') === '☐ Buy milk' && text('#b') === '☐ Walk the dog', 'both cards drawn');
  const first = draws();
  click('#rename');
  await until(() => text('#a') === '☐ Buy milk, 2 litres', 'the rename drawn');
  await settled();
  const renamed = draws();
  click('#tick');
  await until(() => text('#b') === '☑ Walk the dog', 'the tick drawn');
  await settled();
  const ticked = draws();
  return { ok: first === '1/1' && renamed === '2/1' && ticked === '2/2', first, renamed, ticked };
}
