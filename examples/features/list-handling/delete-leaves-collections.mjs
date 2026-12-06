// A deleted doc leaves its list in the same transaction, because the action says so: `remove`
// writes the list without the item and removes the item. `delete only` shows what the hub does
// by itself for a deleted member: nothing, the list still points at it.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { h } from '../../lib/h.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }
const ref = (key) => ({ kind: 'item', key });

export default function demo(stage, { log }) {
  stage.innerHTML = '<ul id="rows"></ul><p class="muted">list.members: <output id="members"></output></p>';
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      { kind: 'item', key: 'i3', data: { name: 'Eggs' } },
      { kind: 'list', key: 'main', data: {}, members: ['i1', 'i2', 'i3'].map(ref) },
    ],
    actions: { list: {
      // Both changes are one transaction: no reader sees the row without the doc going too.
      remove({ key }, tx) {
        tx.members(this, this.members.filter((m) => m.key !== key));
        tx.remove(ref(key));
      },
      delete_only({ key }, tx) { tx.remove(ref(key)); },
    } },
  });
  const ann = world.tab('ann');
  const list = () => ann.store.doc('list', 'main');

  const host = stage.querySelector('#rows');
  const view = track(host, () => {
    const rows = list().combined()?.rows;
    if (!rows) return;
    const act = (name, key) => () => list().action(name, { key }, { queue: true });
    host.replaceChildren(...rows.map(({ doc }) => h('li', {},
      // A deleted doc has no data; what it held is kept in doc_old.
      `${doc.data?.name ?? doc.doc_old?.name} (${doc.state}) `,
      h('button', { onclick: act('remove', doc.key) }, 'Remove'), ' ',
      h('button', { onclick: act('delete_only', doc.key), disabled: doc.gone }, 'Delete only'))));
    stage.querySelector('#members').textContent = list().members.map((m) => m.key).join(' ');
  });

  // A second connection to the hub, by hand, to print each transaction a reader of the list is sent.
  const wire = world.hub().connect({ actor: 'user:wire', send(msg) {
    if (msg.type !== 'tx' || msg.ver_g === 1) return;
    log(`tx ${msg.ver_g}: ${msg.changes.map((c) => `${c.kind}#${c.key} ${c.gone ? 'gone' : `members ${c.members.map((m) => m.key).join(' ')}`}`).join(' + ')}`);
  } });
  wire.receive({ type: 'sub', id: 1, kind: 'list', key: 'main' });

  return () => { view.disconnect(); wire.close(); world.stop(); };
}

export async function check(stage, { click, text, texts, until, lines }) {
  const rows = () => texts('#rows li').map((t) => t.replace(/\s*Remove\s*Delete only$/, ''));
  await until(() => rows().join() === 'Milk (normal),Bread (normal),Eggs (normal)', 'three rows');
  click(stage.querySelectorAll('#rows li')[1].querySelector('button')); // Remove Bread
  await until(() => rows().join() === 'Milk (normal),Eggs (normal)' && lines().length === 1, 'Bread and its row gone together');
  const removed = { line: lines()[0], members: text('#members') };
  click(stage.querySelectorAll('#rows li')[1].querySelectorAll('button')[1]); // Delete only Eggs
  await until(() => rows().join() === 'Milk (normal),Eggs (deleted)' && lines().length === 2, 'Eggs deleted and still listed');
  const kept = { line: lines()[1], members: text('#members') };
  const ok = removed.line === 'tx 2: list#main members i1 i3 + item#i2 gone' && removed.members === 'i1 i3'
    && kept.line === 'tx 3: item#i3 gone' && kept.members === 'i1 i3';
  return { ok, removed, kept };
}
