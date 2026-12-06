// Every change says who made it, and the store says whether it is a surprise. The link tells
// the page of each doc a transaction changed (on_doc); the log prints the author it carried and
// whether the store left the doc acknowledged. A notice for the reader is made from these two.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { h } from '../../lib/h.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }
const ref = (key) => ({ kind: 'item', key });

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <ul id="rows"></ul>
    <div class="row"><button id="ann-rename">Ann renames Milk</button><button id="bo-rename">Bo renames Bread</button>
      <button id="bo-add">Bo adds an item</button></div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      { kind: 'list', key: 'main', data: {}, members: ['i1', 'i2'].map(ref) },
    ],
    actions: { list: { add({ name }, tx) { tx.members(this, [...this.members, tx.create('item', { name })]); } } },
  });
  const ann = world.tab('ann', {
    // `by` is the agent the change named; a doc's first version names none here and is skipped.
    on_doc(doc) {
      const { by } = ann.link.model(doc);
      if (by) log(`${by} changed ${doc.id}: ${doc.acknowledged ? 'no surprise' : 'a surprise'}`);
    },
  });

  const host = stage.querySelector('#rows');
  const view = track(host, () => {
    const rows = ann.store.doc('list', 'main').combined()?.rows ?? [];
    host.replaceChildren(...rows.map(({ doc, tag }) => h('li', { 'data-tag': tag }, doc.data?.name ?? '…', h('small', { class: 'muted' }, ` ${tag}`))));
  });

  // Ann acts through her tab. Bo's actions are run at the source as the hub runs them for a tab of his.
  stage.querySelector('#ann-rename').onclick = () => ann.store.doc('item', 'i1').action('set', { name: 'Oat milk' }, { queue: true });
  stage.querySelector('#bo-rename').onclick = () => world.source.run('set', 'item', 'i2', { name: 'Rye bread' }, { actor: 'user:bo' });
  stage.querySelector('#bo-add').onclick = () => world.source.run('add', 'list', 'main', { name: 'Tea' }, { actor: 'user:bo' });

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, texts, until, lines }) {
  await until(() => texts('#rows li').join() === 'Milk current,Bread current', 'the two rows');
  click('#ann-rename');
  await until(() => lines().length === 1, 'ann\'s own change');
  click('#bo-rename');
  await until(() => lines().length === 2, 'bo\'s rename');
  click('#bo-add');
  await until(() => lines().length === 4, 'bo\'s addition');
  const want = ['user:ann changed item#i1: no surprise', 'user:bo changed item#i2: a surprise',
    'user:bo changed list#main: a surprise', 'user:bo changed item#item-1: no surprise'];
  const rows = texts('#rows li').join();
  return { ok: lines().join('|') === want.join('|') && rows === 'Oat milk current,Rye bread changed,Tea added', lines: lines(), rows };
}
