// Empty is not loading. list.items is undefined while the list or one of its items is on its
// way, and an empty array once the list is known to have none. The draw tells them apart.
import { Doc } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Doc {
  static kind = 'list';
  static relations = { items: { kind: 'item', many: true } };
}

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="list"></p>
    <p class="muted">shown so far: <output id="history"></output></p>
    <div class="row"><button id="remove">Remove the last todo (slow hub: 0.3 s)</button></div>`;
  const world = make_world({
    kinds: [List, Item],
    docs: [
      { kind: 'list', key: 'main', data: { items: ['i1'] } },
      { kind: 'item', key: 'i1', data: { name: 'Buy milk' } },
    ],
    actions: { list: { remove_last(params, tx) { tx.set(this, { items: this.data.items.slice(0, -1) }); } } },
  });
  world.slow(300);
  const { store } = world.tab('ann');

  const host = stage.querySelector('#list');
  const history = [];
  const view = track(host, () => {
    const items = store.doc('list', 'main').items;
    const text = items === undefined ? 'loading…' : items.length === 0 ? 'No todos' : items.map((item) => item.data.name).join(', ');
    host.textContent = text;
    if (history.at(-1) !== text) history.push(text);
    stage.querySelector('#history').textContent = history.join(' → ');
  });
  stage.querySelector('#remove').onclick = () => store.doc('list', 'main').action('remove_last', {}, { queue: true });

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const first = text('#list');
  await until(() => text('#list') === 'Buy milk', 'the todo drawn');
  const loaded = text('#history');
  click('#remove');
  await until(() => text('#list') === 'No todos', 'the empty list drawn');
  const history = text('#history');
  return { ok: first === 'loading…' && loaded === 'loading… → Buy milk' && history === 'loading… → Buy milk → No todos', first, history };
}
