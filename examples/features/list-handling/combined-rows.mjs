// combined() gives the rows to draw, each with a tag. A row another agent added stands where the
// source put it, a removed row stays after the row that preceded it, and a row whose own data
// another agent changed is tagged changed.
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
    <ol id="rows"></ol>
    <div class="row"><button id="add">Bo adds Tea second</button><button id="remove">Bo removes Bread</button>
      <button id="rename">Bo renames Eggs</button></div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      { kind: 'item', key: 'i3', data: { name: 'Eggs' } },
      { kind: 'list', key: 'main', data: {}, members: ['i1', 'i2', 'i3'].map(ref) },
    ],
    actions: { list: {
      add_second({ name }, tx) { tx.members(this, [this.members[0], tx.create('item', { name }), ...this.members.slice(1)]); },
      remove({ key }, tx) { tx.members(this, this.members.filter((m) => m.key !== key)); },
    } },
  });
  const ann = world.tab('ann');

  const host = stage.querySelector('#rows');
  const view = track(host, () => {
    const shown = ann.store.doc('list', 'main').combined();
    if (!shown) return;
    // A row is {id, doc, tag, held}. The tag is all this draw adds to the name.
    host.replaceChildren(...shown.rows.map((row) => h('li', { 'data-tag': row.tag }, row.doc.data.name, h('small', { class: 'muted' }, ` ${row.tag}`))));
  });

  // Bo's actions, run at the source as the hub runs them for a tab of his.
  const bo = (name, kind, key, params) => () => world.source.run(name, kind, key, params, { actor: 'user:bo' });
  stage.querySelector('#add').onclick = bo('add_second', 'list', 'main', { name: 'Tea' });
  stage.querySelector('#remove').onclick = bo('remove', 'list', 'main', { key: 'i2' });
  stage.querySelector('#rename').onclick = bo('set', 'item', 'i3', { name: 'Free-range eggs' });

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, texts, until }) {
  const rows = () => texts('#rows li').join();
  await until(() => rows() === 'Milk current,Bread current,Eggs current', 'three current rows');
  click('#add');
  await until(() => rows() === 'Milk current,Tea added,Bread current,Eggs current', 'the added row in second place');
  click('#remove');
  await until(() => rows() === 'Milk current,Bread removed,Tea added,Eggs current', 'the removed row kept in its place');
  click('#rename');
  await until(() => rows().endsWith('changed'), 'the changed row');
  return { ok: rows() === 'Milk current,Bread removed,Tea added,Free-range eggs changed', rows: texts('#rows li') };
}
