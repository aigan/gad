// A removed item stays readable. A row taken off the list keeps its doc and so its data. A doc
// the source deleted has no data any more, and keeps what it last held in doc_old.
import { Doc, can_act } from '../../../gad/doc.mjs';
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
    <div class="row"><button id="off">Bo takes Milk off the list</button><button id="delete">Bo deletes Bread</button>
      <button id="ack">Acknowledge</button></div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      { kind: 'list', key: 'main', data: {}, members: ['i1', 'i2'].map(ref) },
    ],
    actions: { list: {
      off({ key }, tx) { tx.members(this, this.members.filter((m) => m.key !== key)); },
      delete({ key }, tx) { tx.members(this, this.members.filter((m) => m.key !== key)); tx.remove(ref(key)); },
    } },
  });
  const ann = world.tab('ann');
  const list = () => ann.store.doc('list', 'main');

  const host = stage.querySelector('#rows');
  const view = track(host, () => {
    const rows = list().combined()?.rows;
    if (!rows) return;
    host.replaceChildren(...rows.map(({ doc, tag }) => h('li', { 'data-tag': tag },
      doc.data ? `${doc.data.name}, from data` : `${doc.doc_old.name}, from doc_old`,
      // can_act says why no action may be sent on the doc, or '' when one may.
      h('small', { class: 'muted' }, ` · ${tag} · doc ${doc.state} · ${can_act(doc) || 'takes actions'}`))));
  });

  // Bo's actions, run at the source as the hub runs them for a tab of his.
  const bo = (name, key) => () => world.source.run(name, 'list', 'main', { key }, { actor: 'user:bo' });
  stage.querySelector('#off').onclick = bo('off', 'i1');
  stage.querySelector('#delete').onclick = bo('delete', 'i2');
  stage.querySelector('#ack').onclick = () => list().acknowledge();

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, texts, until }) {
  await until(() => texts('#rows li').length === 2, 'two rows');
  const before = texts('#rows li');
  click('#off');
  await until(() => texts('#rows li')[0].includes('removed'), 'Milk removed');
  click('#delete');
  await until(() => texts('#rows li')[1].includes('removed'), 'Bread removed');
  const removed = texts('#rows li');
  click('#ack');
  await until(() => texts('#rows li').length === 0, 'the rows gone once acknowledged');
  const ok = before.join('|') === 'Milk, from data · current · doc normal · takes actions|Bread, from data · current · doc normal · takes actions'
    && removed.join('|') === 'Milk, from data · removed · doc normal · it was removed from list#main|Bread, from doc_old · removed · doc deleted · it is gone';
  return { ok, before, removed };
}
