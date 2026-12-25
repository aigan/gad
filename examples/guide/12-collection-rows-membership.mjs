// Step 12, second demo: membership() beside combined(). A draw that needs only who is listed
// reads membership(); it holds the list and not the items, so an item's change passes it by.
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
        <p><span id="count"></span> <span class="muted">draws: <output id="count-draws">0</output></span></p>
        <ul id="rows"></ul>
        <p class="muted">draws of the rows: <output id="rows-draws">0</output></p></section>
      <section class="tab"><h4>bo</h4>
        <ul id="bo"></ul>
        <div class="row"><button id="check">Bo checks off Milk</button><button id="add">Bo adds Oat milk</button></div></section>
    </div>`;
  const world = make_world({
    kinds: [Item, ShoppingList],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk', done: false } },
      { kind: 'item', key: 'i2', data: { name: 'Bread', done: false } },
      { kind: 'list', key: 'main', data: {}, members: [{ kind: 'item', key: 'i1' }, { kind: 'item', key: 'i2' }] },
    ],
    actions: { list: {
      add({ name }, tx) { tx.members(this, [...this.members, tx.create('item', { name, done: false }, 'i3')]); },
    } },
  });
  const ann = world.tab('ann');
  const bo = world.tab('bo');
  const line = (doc) => `${doc.data?.done ? '☑' : '☐'} ${doc.data?.name ?? ''}`;
  const draws = { count: 0, rows: 0 };

  // The count reads membership(): rows of {id, kind, key, tag}, with no docs in them.
  const count = stage.querySelector('#count');
  const count_view = track(count, () => {
    const listed = ann.store.doc('list', 'main').membership();
    if (!listed) return;
    count.textContent = `${listed.rows.length} listed`;
    stage.querySelector('#count-draws').textContent = ++draws.count;
  });
  // The rows read combined(): every member's doc as well, so a member's change draws them again.
  const rows = stage.querySelector('#rows');
  const rows_view = track(rows, () => {
    const shown = ann.store.doc('list', 'main').combined();
    if (!shown) return;
    rows.replaceChildren(...shown.rows.map((row) => {
      const li = Object.assign(document.createElement('li'), { textContent: line(row.doc) });
      li.dataset.tag = row.tag;
      return li;
    }));
    stage.querySelector('#rows-draws').textContent = ++draws.rows;
  });

  // Bo's tab draws the list, so his store holds the docs he acts on.
  const bo_host = stage.querySelector('#bo');
  const bo_view = track(bo_host, () => {
    const shown = bo.store.doc('list', 'main').combined()?.rows ?? [];
    bo_host.replaceChildren(...shown.map((row) => Object.assign(document.createElement('li'), { textContent: line(row.doc) })));
  });
  stage.querySelector('#check').onclick = () => bo.store.doc('item', 'i1').action('set', { done: true }, { queue: true });
  stage.querySelector('#add').onclick = (event) => {
    event.target.disabled = true; // the source has one Oat milk to add
    bo.store.doc('list', 'main').action('add', { name: 'Oat milk' }, { queue: true });
  };

  return () => { count_view.disconnect(); rows_view.disconnect(); bo_view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const rows = () => [...stage.querySelectorAll('#rows li')].map((li) => `${li.textContent}:${li.dataset.tag}`).join(' | ');
  // Bo's list too: his action is refused until his tab has read Milk.
  await until(() => rows() === '☐ Milk:current | ☐ Bread:current' && text('#count') === '2 listed'
    && texts('#bo li').join(' | ') === '☐ Milk | ☐ Bread', 'ann\'s and bo\'s lists');
  const first = { count: +text('#count-draws'), rows: +text('#rows-draws') };
  click('#check');
  await until(() => rows() === '☑ Milk:changed | ☐ Bread:current', 'Milk drawn as changed');
  const checked = { count: +text('#count-draws'), rows: +text('#rows-draws') };
  click('#add');
  await until(() => text('#count') === '3 listed' && rows().endsWith('☐ Oat milk:added'), 'the added row and the new count');
  const added = { count: +text('#count-draws'), rows: +text('#rows-draws') };
  const ok = checked.count === first.count && checked.rows > first.rows && added.count > checked.count && added.rows > checked.rows;
  return { ok, first, checked, added };
}
