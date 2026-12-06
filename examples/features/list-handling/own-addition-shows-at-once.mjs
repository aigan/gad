// The reader's own addition shows at once. The source keeps one item reserved for ann's tab (a
// tentative doc). list.add() runs the action that stores it and draws its row meanwhile, tagged
// `new`. The answer makes the same row an ordinary member; a refusal takes the row away.
import { until } from '../../../gad/engine.mjs';
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { Refusal } from '../../../gad/hub.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { h } from '../../lib/h.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }
class Spare extends Doc { static kind = 'spare'; } // the page's own note of the key reserved for it

export default function demo(stage) {
  stage.innerHTML = `
    <ul id="rows"></ul>
    <form class="row"><input id="name" placeholder="New item" size="12" aria-label="New item"><button id="add">Add</button></form>
    <label><input type="checkbox" id="refuse"> The source refuses the next add</label>
    <p class="error" id="error"></p>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'list', key: 'main', data: {}, members: [{ kind: 'item', key: 'i1' }] },
    ],
    actions: { list: {
      // Reserves an item for the tab that asks: nothing is stored, and no other tab is sent it.
      item_new(_, tx) { return tx.tentative('item', { name: '' }); },
      // Stores the reserved item under the key it already has, and lists it.
      item_add({ item, name }, tx) {
        if (stage.querySelector('#refuse').checked) throw new Refusal('denied', `the shop has no ${name}`);
        tx.create('item', { name }, item);
        tx.members(this, [...this.members, { kind: 'item', key: item }]);
      },
    } },
    link: { ack_min_ms: 5000 }, // the slow hub below must not look like a dead connection
  });
  world.slow(400); // every message takes 0.4 s, so the wait for the hub's answer can be seen
  const ann = world.tab('ann', { kinds: [Item, List, Spare] });
  const list = () => ann.store.doc('list', 'main');
  const spare = ann.store.local('spare', 'ann', { key: null });
  const input = stage.querySelector('#name');

  const host = stage.querySelector('#rows');
  const view = track(host, () => {
    const rows = list().combined()?.rows;
    if (!rows) return;
    // A `new` row's doc has no stored name yet: draw what the page staged on it.
    host.replaceChildren(...rows.map(({ doc, tag }) => h('li', { 'data-tag': tag }, doc.doc_new?.name ?? doc.data?.name ?? '', h('small', { class: 'muted' }, ` ${tag}`))));
    stage.querySelector('#error').textContent = list().error ? `${list().error.class}: ${list().error.why}` : '';
    // The reserved doc is read here: a doc no draw reads is let go after a second.
    stage.querySelector('#add').disabled = !(spare.data.key && ann.store.doc('item', spare.data.key).data);
  });

  const reserve = async () => {
    const reserved = await list().action('item_new', {}, { queue: true });
    ann.store.apply(spare, { data: { key: reserved.key } });
  };
  until(() => list().members).then(reserve); // an action needs the list's first answer

  stage.querySelector('form').onsubmit = async (event) => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name) return;
    const key = spare.data.key;
    const item = ann.store.doc('item', key);
    ann.store.apply(spare, { data: { key: null } }); // Add is off until the page holds a reserved item again
    input.value = '';
    item.stage({ name }); // the typed name, kept beside the doc's data
    try {
      await list().add(item, 'item_add', { item: key, name }, { queue: true }); // the row is there now
      reserve(); // that doc is a member now; ask for the next one
    } catch {
      ann.store.apply(spare, { data: { key } }); // refused: add() took the row away, and the reserved item is still ours
    }
    item.unstage();
  };

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, texts, until }) {
  const add = stage.querySelector('#add');
  await until(() => texts('#rows li').join() === 'Milk current' && !add.disabled, 'the list and a reserved item', 8000);
  type('#name', 'Tea');
  click('#add');
  // At once: well inside the 0.4 s the action needs to reach the hub.
  await until(() => texts('#rows li').length === 2, 'the new row at once', 200);
  const at_once = texts('#rows li').join();
  await until(() => texts('#rows li').join() === 'Milk current,Tea current' && !add.disabled, 'the row an ordinary member', 8000);
  click('#refuse');
  type('#name', 'Gold');
  click('#add');
  await until(() => texts('#rows li').length === 3, 'the refused row at once', 200);
  const tried = texts('#rows li').join();
  await until(() => text('#error') !== '', 'the refusal', 8000);
  const refused = { rows: texts('#rows li').join(), error: text('#error') };
  click('#refuse');
  type('#name', 'Rice');
  click('#add');
  await until(() => texts('#rows li').join() === 'Milk current,Tea current,Rice current' && text('#error') === '', 'the next add stored', 8000);
  const ok = at_once === 'Milk current,Tea new' && tried === 'Milk current,Tea current,Gold new'
    && refused.rows === 'Milk current,Tea current' && refused.error === 'denied: the shop has no Gold';
  return { ok, at_once, tried, refused };
}
