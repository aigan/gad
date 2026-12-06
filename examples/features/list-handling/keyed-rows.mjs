// Keyed rows keep their element. Both lists draw the same collection. The left one keeps one
// <li> per row id and uses it again in every draw; the right one makes new elements each draw.
// What the reader typed in a row survives only on the left.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }
const ref = (key) => ({ kind: 'item', key });

export default function demo(stage) {
  stage.innerHTML = `
    <div class="tabs">
      <section class="tab"><h4>keyed by row.id</h4><ul id="keyed"></ul></section>
      <section class="tab"><h4>not keyed</h4><ul id="plain"></ul></section>
    </div>
    <div class="row"><button id="add">Bo adds an item</button><button id="remove">Bo removes the first item</button></div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      { kind: 'list', key: 'main', data: {}, members: ['i1', 'i2'].map(ref) },
    ],
    actions: { list: {
      add({ name }, tx) { tx.members(this, [...this.members, tx.create('item', { name })]); },
      drop(_, tx) { tx.members(this, this.members.slice(1)); },
    } },
  });
  const ann = world.tab('ann');
  const rows_of = () => ann.store.doc('list', 'main').combined()?.rows.filter((row) => row.tag !== 'removed') ?? [];
  const make = () => Object.assign(document.createElement('li'), { innerHTML: '<span></span> <input placeholder="note" size="8" aria-label="Note">' });
  const fill = (li, row) => { li.firstChild.textContent = row.doc.data?.name ?? '…'; return li; };

  // Keyed: the element made for a row id is kept, and found again by that id.
  const made = new Map();
  const keyed = track(stage.querySelector('#keyed'), (host) => {
    host.replaceChildren(...rows_of().map((row) => {
      if (!made.has(row.id)) made.set(row.id, make());
      return fill(made.get(row.id), row);
    }));
  });
  // Not keyed: every draw makes every row again.
  const plain = track(stage.querySelector('#plain'), (host) => {
    host.replaceChildren(...rows_of().map((row) => fill(make(), row)));
  });

  // Bo's actions, run at the source as the hub runs them for a tab of his.
  const bo = (name, params) => () => world.source.run(name, 'list', 'main', params, { actor: 'user:bo' });
  stage.querySelector('#add').onclick = bo('add', { name: 'Tea' });
  stage.querySelector('#remove').onclick = bo('drop', {});

  return () => { keyed.disconnect(); plain.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, until }) {
  const notes = (id) => [...stage.querySelectorAll(`#${id} li`)].map((li) => `${li.firstChild.textContent}:${li.querySelector('input').value}`).join();
  await until(() => notes('keyed') === 'Milk:,Bread:' && notes('plain') === 'Milk:,Bread:', 'two rows in both lists');
  const bread = stage.querySelectorAll('#keyed li')[1];
  type(bread.querySelector('input'), 'rye');
  type(stage.querySelectorAll('#plain li')[1].querySelector('input'), 'rye');
  click('#add');
  await until(() => stage.querySelectorAll('#plain li').length === 3, 'the added row');
  click('#remove');
  await until(() => stage.querySelectorAll('#plain li').length === 2, 'the first row gone');
  const saw = { keyed: notes('keyed'), plain: notes('plain'), same_element: stage.querySelectorAll('#keyed li')[0] === bread };
  return { ok: saw.keyed === 'Bread:rye,Tea:' && saw.plain === 'Bread:,Tea:' && saw.same_element, ...saw };
}
