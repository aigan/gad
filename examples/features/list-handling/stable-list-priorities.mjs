// Three ways to draw one busy list, and what each keeps still. Watch where Eggs is.
// Plain: member_docs, the source's list as it is. Acknowledgement: combined(), where a row
// another agent removed stays in place. Hold: combined(viewer) while the viewer holds, where a
// row another agent added is kept back as well.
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
    <div class="row">
      <label><input type="radio" name="mode" value="plain" checked> Plain</label>
      <label><input type="radio" name="mode" value="ack"> Acknowledgement</label>
      <label><input type="radio" name="mode" value="hold"> Acknowledgement and hold</label>
    </div>
    <ol id="rows"></ol>
    <p class="muted">the source's list: <output id="source"></output></p>
    <p>Eggs is row <output id="at" class="value"></output></p>
    <div class="row"><button id="add">Bo adds an item at the top</button><button id="remove">Bo removes the item above Eggs</button></div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'Milk', data: {} },
      { kind: 'item', key: 'Bread', data: {} },
      { kind: 'item', key: 'Eggs', data: {} },
      { kind: 'list', key: 'main', data: {}, members: ['Milk', 'Bread', 'Eggs'].map(ref) },
    ],
    actions: { list: {
      add_top({ key }, tx) { tx.members(this, [tx.create('item', {}, key), ...this.members]); },
      remove_above({ key }, tx) { tx.members(this, this.members.filter((_, at) => this.members[at + 1]?.key !== key)); },
    } },
  });
  const ann = world.tab('ann');
  const list = () => ann.store.doc('list', 'main');
  const viewer = list().viewer();
  let mode = 'plain';

  const host = stage.querySelector('#rows');
  const view = track(host, () => {
    if (!list().members) return;
    const rows = mode === 'plain'
      ? list().member_docs.map((doc) => ({ doc, tag: '' }))
      : list().combined(mode === 'hold' ? viewer : undefined).rows;
    host.replaceChildren(...rows.map((row) => h('li', { 'data-tag': row.tag }, row.doc.key, h('small', { class: 'muted' }, ` ${row.tag}`))));
    stage.querySelector('#source').textContent = list().members.map((m) => m.key).join(' ');
    stage.querySelector('#at').textContent = rows.findIndex((row) => row.doc.key === 'Eggs') + 1;
  });

  // Choosing a mode accepts the list as it is, so each mode starts from a settled list. In
  // `hold` the viewer holds from then on, as it would while the reader's pointer is in the list.
  for (const radio of stage.querySelectorAll('input')) radio.onchange = () => {
    mode = radio.value;
    viewer.release();
    list().acknowledge();
    if (mode === 'hold') viewer.hold();
    view.request_update(); // `mode` is a plain variable: no draw follows it by itself
  };

  // Bo's actions, run at the source as the hub runs them for a tab of his.
  let n = 0;
  stage.querySelector('#add').onclick = () => world.source.run('add_top', 'list', 'main', { key: `New${++n}` }, { actor: 'user:bo' });
  stage.querySelector('#remove').onclick = () => world.source.run('remove_above', 'list', 'main', { key: 'Eggs' }, { actor: 'user:bo' });

  return () => { view.disconnect(); viewer.dispose(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const moves = {};
  await until(() => text('#at') === '3', 'Eggs in row 3');
  for (const mode of ['plain', 'ack', 'hold']) {
    click(`input[value=${mode}]`);
    await until(() => !texts('#rows li').some((row) => /(added|removed)$/.test(row)), 'the accepted list drawn');
    const start = text('#at');
    let source = text('#source');
    click('#add');
    await until(() => text('#source') !== source, 'bo\'s addition at the source');
    const added = text('#at');
    source = text('#source');
    click('#remove');
    await until(() => text('#source') !== source, 'bo\'s removal at the source');
    moves[mode] = `${start} ${added} ${text('#at')}`;
  }
  return { ok: moves.plain === '3 4 3' && moves.ack === '3 4 4' && moves.hold === '3 3 3', moves, rows: texts('#rows li') };
}
