// Rows patched in place by id. This draw keeps one element per row id, writes a changed name
// into the element that is already there, and touches the list's children only when the rows
// themselves differ. A row whose content changes stays in the document, and so keeps the focus.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }
const ref = (key) => ({ kind: 'item', key });

export default function demo(stage) {
  stage.innerHTML = `
    <ul id="rows"></ul>
    <p class="muted">elements made: <output id="made">0</output> · times the list's children were replaced: <output id="replaced">0</output></p>
    <div class="row"><button id="rename">Bo renames Bread</button><button id="add">Bo adds an item</button></div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      { kind: 'list', key: 'main', data: {}, members: ['i1', 'i2'].map(ref) },
    ],
    actions: { list: { add({ name }, tx) { tx.members(this, [...this.members, tx.create('item', { name })]); } } },
  });
  const ann = world.tab('ann');

  const host = stage.querySelector('#rows');
  const made = new Map(); // row id → its <li>
  let replaced = 0;
  const view = track(host, () => {
    const rows = ann.store.doc('list', 'main').combined()?.rows;
    if (!rows) return;
    const items = rows.map((row) => {
      if (!made.has(row.id)) made.set(row.id, Object.assign(document.createElement('li'), { innerHTML: '<span></span> <input placeholder="note" size="8" aria-label="Note">' }));
      const li = made.get(row.id);
      li.firstChild.textContent = row.doc.data?.name ?? '…'; // the content, written in place
      return li;
    });
    // Taking an element out and putting it back drops its focus, so do it only for a new set of rows.
    if (items.length !== host.children.length || items.some((li, at) => host.children[at] !== li)) {
      host.replaceChildren(...items);
      stage.querySelector('#replaced').textContent = ++replaced;
    }
    stage.querySelector('#made').textContent = made.size;
  });

  // Bo's actions, run at the source as the hub runs them for a tab of his.
  const names = ['Rye bread', 'White bread', 'Bread'];
  let n = 0;
  stage.querySelector('#rename').onclick = () => world.source.run('set', 'item', 'i2', { name: names[n++ % 3] }, { actor: 'user:bo' });
  stage.querySelector('#add').onclick = () => world.source.run('add', 'list', 'main', { name: 'Tea' }, { actor: 'user:bo' });

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, until }) {
  const names = () => [...stage.querySelectorAll('#rows span')].map((span) => span.textContent).join();
  await until(() => names() === 'Milk,Bread', 'two rows');
  const input = stage.querySelectorAll('#rows input')[1];
  input.focus();
  type(input, 'two loaves');
  click('#rename');
  await until(() => names() === 'Milk,Rye bread', 'the rename');
  const renamed = { made: text('#made'), replaced: text('#replaced'), focus: document.activeElement === input, note: input.value };
  click('#add');
  await until(() => names() === 'Milk,Rye bread,Tea', 'the added row');
  const added = { made: text('#made'), replaced: text('#replaced'), note: input.value };
  const ok = renamed.made === '2' && renamed.replaced === '1' && renamed.focus && renamed.note === 'two loaves'
    && added.made === '3' && added.replaced === '2' && added.note === 'two loaves';
  return { ok, renamed, added };
}
