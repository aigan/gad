// Waiting for a condition instead of a time. until(pred) resolves when the data says so;
// settled() resolves when every queued draw has run. The list is drawn at a pace of 0.2 s, so
// the two moments are apart: the data has the new item before the page shows it.
import { Doc } from '../../../gad/doc.mjs';
import { until } from '../../../gad/engine.mjs';
import { track, need, settled } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Doc {
  static kind = 'list';
  static relations = { items: { kind: 'item', many: true } };
}

export default function demo(stage, { log }) {
  stage.innerHTML = `<ul id="todos"></ul><div class="row"><button id="add">Add a todo and wait</button></div>`;
  const world = make_world({
    kinds: [List, Item],
    docs: [
      { kind: 'list', key: 'main', data: { items: ['i1', 'i2'] } },
      { kind: 'item', key: 'i1', data: { name: 'Buy milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Walk the dog' } },
    ],
    actions: { list: { add({ name }, tx) {
      const item = tx.create('item', { name });
      tx.set(this, { items: [...this.data.items, item.key] });
    } } },
  });
  const { store } = world.tab('ann');
  const list = () => store.doc('list', 'main');

  const host = stage.querySelector('#todos');
  const view = track(host, () => {
    const [items] = need(list().items);
    host.replaceChildren(...items.map((item) => Object.assign(document.createElement('li'), { textContent: item.data.name })));
  }, { pace: 200 });
  const drawn = () => `${host.children.length} rows drawn`;

  stage.querySelector('#add').onclick = async () => {
    const want = list().data.items.length + 1;
    const answered = list().action('add', { name: `Todo ${want}` }, { queue: true });
    log(`sent: ${drawn()}`);
    await until(() => list().items?.length === want);   // checked again whenever what it read changes
    log(`until: ${want} items in the data, ${drawn()}`);
    await settled();                                     // no host is waiting to be drawn
    log(`settled: ${drawn()}`);
    await answered;
  };

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, texts, until: wait, lines }) {
  await wait(() => texts('#todos li').length === 2, 'the two todos drawn');
  click('#add');
  await wait(() => lines().length === 3, 'the three log lines');
  const want = ['sent: 2 rows drawn', 'until: 3 items in the data, 2 rows drawn', 'settled: 3 rows drawn'];
  return { ok: lines().join('|') === want.join('|') && texts('#todos li').at(-1) === 'Todo 3', lines: lines() };
}
