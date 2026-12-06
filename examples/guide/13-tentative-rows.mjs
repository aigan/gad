// Step 13: a row before the hub answers. The source reserves items for ann's tab ahead of time
// (tentative docs). An add stages the typed name on one of them and lists it at once as a `new`
// row; the hub's answer turns the same doc into an ordinary row.
import { until } from '../../gad/engine.mjs';
import { Doc } from '../../gad/doc.mjs';
import { Collection } from '../../gad/collection.mjs';
import { track } from '../../gad/track.mjs';
import { make_world } from '../lib/world.mjs';
import { h } from '../lib/h.mjs';

class Item extends Doc { static kind = 'item'; }
class ShoppingList extends Collection { static kind = 'list'; }
class Pool extends Doc { static kind = 'pool'; } // ann's own note of the keys reserved for her

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><label><input type="checkbox" id="slow"> Slow hub: 0.8 s a message</label></div>
    <div class="tabs">
      <section class="tab"><h4>ann</h4><ul id="ann"></ul>
        <form class="row"><input id="name" aria-label="New item" placeholder="New item" size="12"><button id="add">Add</button></form>
        <p class="muted">reserved for ann: <output id="reserved">0</output></p></section>
      <section class="tab"><h4>bo</h4><ul id="bo"></ul></section>
    </div>`;
  const world = make_world({
    kinds: [Item, ShoppingList],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk', done: false } },
      { kind: 'item', key: 'i2', data: { name: 'Bread', done: false } },
      { kind: 'list', key: 'main', data: {}, members: [{ kind: 'item', key: 'i1' }, { kind: 'item', key: 'i2' }] },
    ],
    actions: { list: {
      // Reserves items for the tab that asks. Nothing is stored, and no other tab is sent them.
      item_new({ count }, tx) { return Array.from({ length: count }, () => tx.tentative('item', { name: '', done: false })); },
      // Stores a reserved item under the key it already has, and lists it: one transaction.
      item_add({ item, name }, tx) {
        tx.create('item', { name, done: false }, item);
        tx.members(this, [...this.members, { kind: 'item', key: item }]);
      },
    } },
    // A link drops a connection that takes over a second to acknowledge an action, and a tentative
    // doc ends with its connection. This demo's slow hub is slower than that, so it allows five.
    link: { ack_min_ms: 5000 },
  });
  const ann = world.tab('ann', { kinds: [Item, ShoppingList, Pool] });
  const bo = world.tab('bo');
  const pool = ann.store.local('pool', 'ann', { keys: [] });
  const input = stage.querySelector('#name');
  stage.querySelector('#slow').onchange = (event) => world.slow(event.target.checked ? 800 : 0);

  // Each tab draws the list's rows with their tags. A reserved item's own name is empty: its row shows what was staged.
  const draw_list = (tab, host) => track(host, () => {
    const shown = tab.store.doc('list', 'main').combined();
    if (!shown) return;
    host.replaceChildren(...shown.rows.map(({ doc, tag }) => h('li', { 'data-tag': tag, 'data-key': doc.key },
      doc.doc_new?.name ?? doc.data?.name ?? '', h('small', { class: 'muted' }, ` ${tag}`))));
  });
  // A reserved doc that no draw reads is let go after a second, so ann's tab reads the ones it keeps.
  const reserved = track(stage.querySelector('#reserved'), () => {
    const ready = pool.data.keys.filter((key) => ann.store.doc('item', key).data);
    stage.querySelector('#reserved').textContent = ready.length;
    stage.querySelector('#add').disabled = ready.length === 0;
  });
  const views = [draw_list(ann, stage.querySelector('#ann')), draw_list(bo, stage.querySelector('#bo')), reserved];

  // Both list actions queue: the second waits for the first one's answer and the version it made.
  const reserve = async () => {
    const refs = await ann.store.doc('list', 'main').action('item_new', { count: 3 }, { queue: true });
    ann.store.apply(pool, { data: { keys: [...pool.data.keys, ...refs.map((ref) => ref.key)] } });
  };
  until(() => ann.store.doc('list', 'main').members).then(reserve); // an action needs the list's first answer

  stage.querySelector('form').onsubmit = async (event) => {
    event.preventDefault();
    const [key, ...rest] = pool.data.keys;
    const name = input.value.trim();
    if (!key || !name) return;
    const item = ann.store.doc('item', key);
    ann.store.apply(pool, { data: { keys: rest } });
    input.value = '';
    item.stage({ name });                       // the typed text, kept beside the doc's data
    const added = ann.store.doc('list', 'main').add(item, 'item_add', { item: key, name }, { queue: true }); // the row is there now
    if (rest.length === 0) reserve();
    await added;
    item.unstage();                             // the item's own data holds the name from here on
  };

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, texts, until }) {
  const keys = (tab) => [...stage.querySelectorAll(`#${tab} li`)].map((li) => li.dataset.key).join();
  const both = (ann, bo) => () => texts('#ann li').join() === ann && texts('#bo li').join() === bo;
  const start = 'Milk current,Bread current';
  await until(() => text('#reserved') === '3', 'three items reserved for ann');
  await until(both(start, start), 'two current rows in both tabs');
  click('#slow');
  // At once: each row is there well inside the 0.8 s its action needs to reach the hub, and the count goes 2, 1, 0.
  let rows = start;
  for (const [i, name] of ['Oat milk', 'Eggs', 'Tea'].entries()) {
    type('#name', name);
    click('#add');
    rows += `,${name} new`;
    await until(() => both(rows, start)() && text('#reserved') === String(2 - i), `${name} new in ann only, ${2 - i} reserved`, 300);
  }
  const add_off = stage.querySelector('#add').disabled; // nothing reserved: Add waits for the next three
  const reserved_keys = keys('ann');
  // One at a time, in order: each is stored and in both tabs while the ones after it are still new.
  await until(both(`${start},Oat milk current,Eggs new,Tea new`, `${start},Oat milk added`), 'the first item stored', 15000);
  await until(both(`${start},Oat milk current,Eggs current,Tea new`, `${start},Oat milk added,Eggs added`), 'the second item stored', 15000);
  await until(both(`${start},Oat milk current,Eggs current,Tea current`, `${start},Oat milk added,Eggs added,Tea added`), 'the third item stored', 15000);
  await until(() => text('#reserved') === '3' && !stage.querySelector('#add').disabled, 'the next three reserved', 15000);
  // The rows kept the keys they were reserved with, and bo was sent the same ones.
  const ok = add_off && keys('ann') === reserved_keys && keys('bo') === reserved_keys;
  return { ok, add_off, reserved_keys, ann: texts('#ann li'), bo: texts('#bo li'), bo_keys: keys('bo') };
}
