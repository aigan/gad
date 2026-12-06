// A sort made in the draw follows the docs. The draw reads every row's name to sort by it, so it
// runs again when any name changes and the row moves. The collection's own order, the source's,
// is not touched.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { h } from '../../lib/h.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }
const ref = (key) => ({ kind: 'item', key });

export default function demo(stage) {
  stage.innerHTML = `
    <label><input type="checkbox" id="sort" checked> Sort by name</label>
    <ol id="rows"></ol>
    <p class="muted">list.members: <output id="members"></output></p>
    <div class="row"><button id="rename">Bo renames Bread to Zwieback</button><button id="add">Bo adds Dates</button></div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      { kind: 'item', key: 'i3', data: { name: 'Eggs' } },
      { kind: 'list', key: 'main', data: {}, members: ['i1', 'i2', 'i3'].map(ref) },
    ],
    actions: { list: { add({ name }, tx) { tx.members(this, [...this.members, tx.create('item', { name })]); } } },
  });
  const ann = world.tab('ann');

  const host = stage.querySelector('#rows');
  const sort = stage.querySelector('#sort');
  const view = track(host, () => {
    const list = ann.store.doc('list', 'main');
    const docs = list.member_docs;
    if (!docs || docs.some((doc) => !doc.data)) return; // wait for every name
    // A copy is sorted: member_docs is frozen, and its order is the source's.
    const shown = sort.checked ? [...docs].sort((a, b) => a.data.name.localeCompare(b.data.name)) : docs;
    host.replaceChildren(...shown.map((doc) => h('li', {}, doc.data.name)));
    stage.querySelector('#members').textContent = list.members.map((m) => m.key).join(' ');
  });
  sort.onchange = () => view.request_update(); // the checkbox is no doc: ask for the draw

  // Bo's actions, run at the source as the hub runs them for a tab of his.
  stage.querySelector('#rename').onclick = () => world.source.run('set', 'item', 'i2', { name: 'Zwieback' }, { actor: 'user:bo' });
  stage.querySelector('#add').onclick = () => world.source.run('add', 'list', 'main', { name: 'Dates' }, { actor: 'user:bo' });

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const rows = () => texts('#rows li').join();
  await until(() => rows() === 'Bread,Eggs,Milk', 'the rows sorted by name');
  const members = text('#members');
  click('#rename');
  await until(() => rows() === 'Eggs,Milk,Zwieback', 'the renamed row moved last');
  click('#add');
  await until(() => rows() === 'Dates,Eggs,Milk,Zwieback', 'the added row sorted in');
  const sorted = { rows: rows(), members: text('#members') };
  click('#sort');
  await until(() => rows() === 'Milk,Zwieback,Eggs,Dates', 'the source\'s order');
  return { ok: members === 'i1 i2 i3' && sorted.members === 'i1 i2 i3 item-1', members, sorted, unsorted: rows() };
}
