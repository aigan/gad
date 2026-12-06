// A collection is a doc whose members are an ordered list of pointers to other docs. The source
// writes the list inside a transaction; here one action makes an item and lists it, and a reader
// gets the pointer and the item's data together.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { h } from '../../lib/h.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }

export default function demo(stage) {
  stage.innerHTML = `
    <ol id="rows"></ol>
    <p class="muted">list.members: <output id="members"></output></p>
    <p class="muted">draws: <output id="draws">0</output> · draws with a row still loading: <output id="loading">0</output></p>
    <button id="add">Bo adds an item</button>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      // The list holds pointers, in order. An item's name is that item's own doc.
      { kind: 'list', key: 'main', data: {}, members: [{ kind: 'item', key: 'i1' }, { kind: 'item', key: 'i2' }] },
    ],
    actions: { list: {
      // One transaction: a new doc, and the list written again with a pointer to it at the end.
      add({ name }, tx) { tx.members(this, [...this.members, tx.create('item', { name })]); },
    } },
  });
  const ann = world.tab('ann');

  const host = stage.querySelector('#rows');
  let draws = 0;
  let loading = 0;
  const view = track(host, () => {
    const list = ann.store.doc('list', 'main');
    const rows = list.combined()?.rows;
    if (!rows) return; // the members have not arrived
    host.replaceChildren(...rows.map((row) => h('li', {}, row.doc.data?.name ?? '…')));
    stage.querySelector('#members').textContent = list.members.map((m) => `${m.kind}#${m.key}`).join(', ');
    stage.querySelector('#draws').textContent = ++draws;
    if (rows.some((row) => !row.doc.data)) stage.querySelector('#loading').textContent = ++loading;
  });

  // Bo's action, run at the source as the hub runs it for a tab of his.
  const names = ['Eggs', 'Tea', 'Rice'];
  let n = 0;
  stage.querySelector('#add').onclick = () => world.source.run('add', 'list', 'main', { name: names[n++ % 3] }, { actor: 'user:bo' });

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until, sleep }) {
  await until(() => texts('#rows li').join() === 'Milk,Bread', 'the two seeded rows');
  await sleep(50);
  const before = { draws: Number(text('#draws')), members: text('#members') };
  click('#add');
  await until(() => texts('#rows li').join() === 'Milk,Bread,Eggs', 'the added row with its name');
  await sleep(50);
  const after = { draws: Number(text('#draws')), members: text('#members'), loading: text('#loading') };
  const ok = before.members === 'item#i1, item#i2' && after.members === 'item#i1, item#i2, item#item-1'
    && after.draws === before.draws + 1 && after.loading === '0';
  return { ok, before, after };
}
