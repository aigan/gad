// Versions. A doc's version is two things: the run of its source (ver_base) and the number of
// the transaction that last changed it (ver_g). Each line shows the version this tab holds.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }

export default function demo(stage) {
  stage.innerHTML = `
    <ul class="rows"></ul>
    <div class="row">
      <button class="rename">Rename Milk</button>
      <button class="add">Add Eggs</button>
      <button class="restart">The source restarts</button>
    </div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      // A collection is a doc too, with a version of its own.
      { kind: 'list', key: 'main', data: {}, members: [{ kind: 'item', key: 'i1' }, { kind: 'item', key: 'i2' }] },
    ],
    // One action, one transaction: the new item and the list's new members get the same number.
    actions: { list: { add({ name }, tx) { tx.members(this, [...this.members, tx.create('item', { name })]); } } },
  });
  const { store } = world.tab('ann');

  const host = stage.querySelector('.rows');
  const line = (doc, label) => Object.assign(document.createElement('li'), { textContent: `${label}: ${doc.version.ver_base}·${doc.version.ver_g}` });
  const view = track(host, () => {
    const list = store.doc('list', 'main');
    const docs = list.member_docs;
    if (!docs || docs.some((doc) => !doc.data)) return; // not all here yet
    host.replaceChildren(line(list, 'the list'), ...docs.map((doc) => line(doc, doc.data.name)));
  });

  stage.querySelector('.rename').onclick = () => store.doc('item', 'i1').action('set', { name: 'Oat milk' }, { queue: true });
  stage.querySelector('.add').onclick = () => store.doc('list', 'main').action('add', { name: 'Eggs' }, { queue: true });
  // A source that starts again takes a new ver_base, counts from 1 and sends every doc again.
  stage.querySelector('.restart').onclick = () => world.source.restart('B');

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, texts, until }) {
  const rows = () => texts('.rows li').join(' | ');
  const seen = [];
  const step = async (want, what) => { await until(() => rows() === want, what).catch(() => {}); seen.push(rows()); return rows() === want; };
  let ok = await step('the list: A·1 | Milk: A·1 | Bread: A·1', 'the first versions');
  click('.rename');
  ok = await step('the list: A·1 | Oat milk: A·2 | Bread: A·1', 'only the renamed item at 2') && ok;
  click('.add');
  ok = await step('the list: A·3 | Oat milk: A·2 | Bread: A·1 | Eggs: A·3', 'the list and the new item at 3') && ok;
  click('.restart');
  ok = await step('the list: B·1 | Oat milk: B·1 | Bread: B·1 | Eggs: B·1', 'every doc under the new base') && ok;
  return { ok, seen };
}
