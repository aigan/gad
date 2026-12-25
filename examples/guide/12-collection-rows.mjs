// Step 12: a collection and its rows. The list is a doc whose members are other docs, in order.
// combined() gives a draw one row per member, tagged with what happened to it since this reader
// last accepted the list.
import { Doc } from '../../gad/doc.mjs';
import { Collection } from '../../gad/collection.mjs';
import { track } from '../../gad/track.mjs';
import { make_world } from '../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class ShoppingList extends Collection { static kind = 'list'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="tabs">
      <section class="tab"><h4>ann</h4>
        <ul id="ann"></ul>
        <label><input type="checkbox" id="hold"> Hold the list</label>
        <p class="muted">changes waiting: <output id="waiting">0</output></p>
        <button id="ack">Acknowledge</button></section>
      <section class="tab"><h4>bo</h4>
        <ul id="bo"></ul>
        <div class="row"><button id="add">Bo adds an item</button><button id="drop">Bo removes the first item</button></div></section>
    </div>`;
  let next = 3;
  const world = make_world({
    kinds: [Item, ShoppingList],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk', done: false } },
      { kind: 'item', key: 'i2', data: { name: 'Bread', done: false } },
      // The source sends a collection's members as pointers; each item's data stays its own doc.
      { kind: 'list', key: 'main', data: {}, members: [{ kind: 'item', key: 'i1' }, { kind: 'item', key: 'i2' }] },
    ],
    actions: { list: {
      add({ name }, tx) { tx.members(this, [...this.members, tx.create('item', { name, done: false }, `i${next++}`)]); },
      drop(_, tx) { tx.members(this, this.members.slice(1)); },
    } },
  });
  const ann = world.tab('ann');
  const bo = world.tab('bo');

  // Ann's rows are keyed: one <li> per row id, made once and used again in every draw, so what
  // the reader typed in a row stays with that row.
  const host = stage.querySelector('#ann');
  const made = new Map();
  const li_of = (row) => {
    if (!made.has(row.id)) made.set(row.id, Object.assign(document.createElement('li'), { innerHTML: '<span></span> <input aria-label="note" placeholder="note" size="10">' }));
    return made.get(row.id);
  };
  // A viewer is this reader's hold on the list: while it holds, no row arrives and none leaves.
  // An app calls hold() and release() as the pointer or the focus enters and leaves the list.
  // Here a checkbox calls them, so the hold lasts while you press bo's buttons.
  const viewer = ann.store.doc('list', 'main').viewer();
  stage.querySelector('#hold').onchange = (event) => (event.target.checked ? viewer.hold() : viewer.release());
  const ann_view = track(host, () => {
    const shown = ann.store.doc('list', 'main').combined(viewer);
    if (!shown) return; // the members have not arrived
    host.replaceChildren(...shown.rows.map((row) => {
      const li = li_of(row);
      li.dataset.tag = row.tag; // current, added, removed or changed
      li.firstChild.textContent = row.doc.data?.name ?? '';
      return li;
    }));
    stage.querySelector('#waiting').textContent = shown.held;
  });
  // Accepting the list: added rows become current, removed rows leave.
  stage.querySelector('#ack').onclick = () => ann.store.doc('list', 'main').acknowledge();

  // Bo's tab draws the same list. His own changes reach him as current rows.
  const bo_host = stage.querySelector('#bo');
  const bo_view = track(bo_host, () => {
    const rows = bo.store.doc('list', 'main').combined()?.rows ?? [];
    bo_host.replaceChildren(...rows.map((row) => {
      const li = Object.assign(document.createElement('li'), { textContent: row.doc.data?.name ?? '' });
      li.dataset.tag = row.tag;
      return li;
    }));
  });
  const names = ['Oat milk', 'Eggs', 'Apples', 'Rice'];
  let n = 0;
  const act = (name, params) => bo.store.doc('list', 'main').action(name, params, { queue: true });
  stage.querySelector('#add').onclick = () => act('add', { name: names[n++ % names.length] });
  stage.querySelector('#drop').onclick = () => act('drop', {});

  return () => { ann_view.disconnect(); bo_view.disconnect(); viewer.dispose(); world.stop(); };
}

export async function check(stage, { click, type, text, until }) {
  const rows = (of) => [...stage.querySelectorAll(`${of} li`)].map((li) => `${li.firstChild.textContent}:${li.dataset.tag}`).join(' ');
  const presses = () => { click('#add'); click('#add'); click('#drop'); };
  // Bo's rows too: his actions are refused until his tab has read the list.
  await until(() => rows('#ann') === 'Milk:current Bread:current' && rows('#bo') === 'Milk:current Bread:current', 'ann\'s and bo\'s two rows');
  const bread = stage.querySelectorAll('#ann li')[1];
  type(bread.querySelector('input'), 'wholegrain');

  // Without a hold: the rows arrive tagged, and bo's own changes are current in his tab.
  presses();
  await until(() => rows('#bo') === 'Bread:current Oat milk:current Eggs:current', 'bo\'s own changes, all current in his tab');
  await until(() => rows('#ann') === 'Milk:removed Bread:current Oat milk:added Eggs:added', 'ann\'s tagged rows');
  const unheld = text('#waiting');
  click('#ack');
  await until(() => rows('#ann') === 'Bread:current Oat milk:current Eggs:current', 'the acknowledged list');
  const same = stage.querySelectorAll('#ann li')[0] === bread && bread.querySelector('input').value === 'wholegrain';

  // With the hold: the same presses bring no row to ann, and the count says three wait.
  click('#hold');
  presses();
  await until(() => rows('#bo') === 'Oat milk:current Eggs:current Apples:current Rice:current', 'bo\'s second round');
  await until(() => text('#waiting') === '3', 'three changes waiting in ann\'s held list');
  const held = rows('#ann');
  click('#hold');
  await until(() => text('#waiting') === '0', 'the hold released');
  const released = rows('#ann');
  const ok = unheld === '0' && same && held === 'Bread:removed Oat milk:current Eggs:current'
    && released === 'Bread:removed Oat milk:current Eggs:current Apples:added Rice:added';
  return { ok, unheld, same, held, released };
}
