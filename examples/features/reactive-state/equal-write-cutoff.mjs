// Equal writes notify nobody. Data is compared by content, so the same data committed again
// draws nothing, and a prepared value whose result stays equal does not wake its readers.
import { Doc } from '../../../gad/doc.mjs';
import { track, need, settled } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc {
  static kind = 'todo';
  static prepared = { long() { return this.data && this.data.name.length > 10; } };
}

export default function demo(stage) {
  stage.innerHTML = `
    <p>Reads the data: <strong id="name"></strong> <span class="muted">draws: <output id="name-draws">0</output></span></p>
    <p>Reads only <code>long</code>: <strong id="long"></strong> <span class="muted">draws: <output id="long-draws">0</output></span></p>
    <div class="row"><button id="same">The source commits the same data, 10 times</button>
      <button id="short">The source commits another short name</button>
      <button id="longer">The source commits a long name</button></div>`;
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk' } }] });
  const { store } = world.tab('ann');
  const counted = (id, draw) => {
    const host = stage.querySelector(`#${id}`);
    let draws = 0;
    return track(host, () => {
      host.textContent = draw(store.doc('todo', 't1'));
      stage.querySelector(`#${id}-draws`).textContent = ++draws;
    });
  };
  const views = [
    counted('name', (todo) => need(todo.data)[0].name),
    counted('long', (todo) => (need(todo.long)[0] ? 'a long name' : 'a short name')),
  ];

  // Each commit is a whole new object from the source, sent to the tab as JSON.
  let name = 'Buy milk';
  const commit = (next) => world.source.commit([{ kind: 'todo', key: 't1', data: { name: name = next } }]);
  stage.querySelector('#same').onclick = () => { for (let i = 0; i < 10; i++) commit(name); };
  stage.querySelector('#short').onclick = () => commit(name === 'Buy tea' ? 'Buy milk' : 'Buy tea');
  stage.querySelector('#longer').onclick = () => commit('Buy tea and biscuits');

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep }) {
  const draws = () => `${text('#name-draws')}/${text('#long-draws')}`;
  await until(() => text('#name') === 'Buy milk' && text('#long') === 'a short name', 'the todo drawn');
  const first = draws();
  click('#same');
  await sleep(150);   // nothing is expected to happen: give the ten commits time to arrive
  await settled();
  const same = draws();
  click('#short');
  await until(() => text('#name') === 'Buy tea', 'the short name drawn');
  await settled();
  const short = draws();
  click('#longer');
  await until(() => text('#long') === 'a long name', 'the long name drawn');
  await settled();
  const longer = draws();
  return { ok: first === '1/1' && same === '1/1' && short === '2/1' && longer === '3/2', first, same, short, longer };
}
