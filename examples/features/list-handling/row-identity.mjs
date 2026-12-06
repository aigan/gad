// Each row keeps its doc and a stable id. The store makes one doc object per kind and key and
// hands out that object every time, so a row's doc is the same object in every draw, and its
// id `kind#key` never changes.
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
    <ul id="rows"></ul>
    <p class="muted">draws: <output id="draws">0</output> · doc objects seen in all draws: <output id="objects">0</output></p>
    <div class="row"><button id="rename">Bo renames Milk</button><button id="add">Bo adds an item</button></div>`;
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
  const objects = new Set(); // every doc object any draw was given
  let draws = 0;
  const view = track(host, () => {
    const rows = ann.store.doc('list', 'main').combined()?.rows;
    if (!rows) return;
    for (const row of rows) objects.add(row.doc);
    host.replaceChildren(...rows.map((row) => h('li', {}, h('code', {}, row.id), ` ${row.doc.data?.name ?? '…'}`,
      // Asking the store again by kind and key gives the row's own doc, not a copy.
      h('small', { class: 'muted' }, ann.store.doc(row.doc.kind, row.doc.key) === row.doc ? ' same doc' : ' another doc'))));
    stage.querySelector('#draws').textContent = ++draws;
    stage.querySelector('#objects').textContent = objects.size;
  });

  // Bo's actions, run at the source as the hub runs them for a tab of his.
  const names = ['Oat milk', 'Soy milk', 'Milk'];
  let n = 0;
  stage.querySelector('#rename').onclick = () => world.source.run('set', 'item', 'i1', { name: names[n++ % 3] }, { actor: 'user:bo' });
  stage.querySelector('#add').onclick = () => world.source.run('add', 'list', 'main', { name: 'Tea' }, { actor: 'user:bo' });

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  await until(() => texts('#rows li').join() === 'item#i1 Milk same doc,item#i2 Bread same doc', 'two rows');
  const first = { draws: Number(text('#draws')), objects: text('#objects') };
  click('#rename');
  await until(() => texts('#rows li')[0] === 'item#i1 Oat milk same doc', 'the rename');
  click('#rename');
  await until(() => texts('#rows li')[0] === 'item#i1 Soy milk same doc', 'the second rename');
  const renamed = { draws: Number(text('#draws')), objects: text('#objects') };
  click('#add');
  await until(() => texts('#rows li').length === 3, 'the third row');
  const added = { rows: texts('#rows li').join(), objects: text('#objects') };
  const ok = first.objects === '2' && renamed.objects === '2' && renamed.draws === first.draws + 2
    && added.objects === '3' && added.rows === 'item#i1 Soy milk same doc,item#i2 Bread same doc,item#item-1 Tea same doc';
  return { ok, first, renamed, added };
}
