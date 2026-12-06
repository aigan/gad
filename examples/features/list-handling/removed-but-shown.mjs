// Another user's change waits for acknowledgement. Bo's rename and removal reach ann's tab at
// once, and her tab keeps what she had accepted beside them: the old name in doc_old, the
// removed row in the list. acknowledge() accepts them.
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
    <div class="row"><button id="rename">Bo renames Milk</button><button id="remove">Bo removes Bread</button>
      <button id="ack">Acknowledge</button></div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      { kind: 'list', key: 'main', data: {}, members: ['i1', 'i2'].map(ref) },
    ],
    actions: { list: { remove({ key }, tx) { tx.members(this, this.members.filter((m) => m.key !== key)); } } },
  });
  const ann = world.tab('ann');
  const list = () => ann.store.doc('list', 'main');

  const host = stage.querySelector('#rows');
  const view = track(host, () => {
    const rows = list().combined()?.rows;
    if (!rows) return;
    host.replaceChildren(...rows.map(({ doc, tag }) => h('li', { 'data-tag': tag }, doc.data.name,
      // A member another agent changed: doc_old is the version this reader accepted.
      h('small', { class: 'muted' }, tag === 'changed' ? ` changed, was ${doc.doc_old.name}` : ` ${tag}`))));
  });

  // Bo's actions, run at the source as the hub runs them for a tab of his.
  const bo = (name, kind, key, params) => world.source.run(name, kind, key, params, { actor: 'user:bo' });
  stage.querySelector('#rename').onclick = () => bo('set', 'item', 'i1', { name: 'Oat milk' });
  stage.querySelector('#remove').onclick = () => bo('remove', 'list', 'main', { key: 'i2' });
  // The list's acknowledge() accepts its membership. Each member's own change is that doc's to accept.
  stage.querySelector('#ack').onclick = () => {
    for (const row of list().combined().rows) row.doc.acknowledge();
    list().acknowledge();
  };

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, texts, until }) {
  await until(() => texts('#rows li').join() === 'Milk current,Bread current', 'the two rows');
  click('#rename');
  click('#remove');
  await until(() => texts('#rows li').join().includes('removed') && texts('#rows li').join().includes('Oat'), 'both changes');
  const waiting = texts('#rows li').join();
  click('#ack');
  await until(() => texts('#rows li').length === 1, 'the acknowledged list');
  const accepted = texts('#rows li').join();
  return { ok: waiting === 'Oat milk changed, was Milk,Bread removed' && accepted === 'Oat milk current', waiting, accepted };
}
