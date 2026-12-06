// The reader's own action shows its result despite the hold. The list is held while the pointer
// is over it, and Remove is a button in the list. viewer.mark_action() lifts the hold for a
// second, so the row the reader removed leaves at once; after that the viewer holds again.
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
    <label><input type="checkbox" id="mark" checked> Remove calls viewer.mark_action() first</label>
    <ul id="rows" class="tab"></ul>
    <p class="muted">hold: <output id="hold"></output> · action window: <output id="window"></output>
      · changes kept back: <output id="waiting"></output></p>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      ...['Milk', 'Bread', 'Eggs', 'Tea'].map((name, at) => ({ kind: 'item', key: `i${at + 1}`, data: { name } })),
      { kind: 'list', key: 'main', data: {}, members: ['i1', 'i2', 'i3', 'i4'].map(ref) },
    ],
    actions: { list: { remove({ key }, tx) { tx.members(this, this.members.filter((m) => m.key !== key)); } } },
  });
  const ann = world.tab('ann');
  const list = () => ann.store.doc('list', 'main');

  const host = stage.querySelector('#rows');
  const viewer = list().viewer();
  host.onpointerenter = () => viewer.hold();
  host.onpointerleave = () => viewer.release();

  const remove = (key) => () => {
    if (stage.querySelector('#mark').checked) viewer.mark_action(); // the reader acted: show what follows
    list().action('remove', { key }, { queue: true });
  };
  const view = track(host, () => {
    const shown = list().combined(viewer);
    if (!shown) return;
    host.replaceChildren(...shown.rows.map((row) => h('li', {}, `${row.doc.data.name} `,
      row.held ? h('small', { class: 'muted' }, 'removed, kept by the hold') : h('button', { onclick: remove(row.doc.key) }, 'Remove'))));
    stage.querySelector('#hold').textContent = viewer.holding ? 'on' : 'off';
    stage.querySelector('#window').textContent = viewer.acting ? 'open' : 'closed';
    stage.querySelector('#waiting').textContent = shown.held;
  });

  return () => { view.disconnect(); viewer.dispose(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const rows = () => texts('#rows li').map((row) => row.replace(/\s*Remove$/, '')).join();
  const remove = (at) => click(stage.querySelectorAll('#rows li')[at].querySelector('button'));
  await until(() => rows() === 'Milk,Bread,Eggs,Tea', 'four rows');
  stage.querySelector('#rows').dispatchEvent(new PointerEvent('pointerenter'));
  await until(() => text('#hold') === 'on', 'the hold');
  remove(0);
  await until(() => rows() === 'Bread,Eggs,Tea', 'Milk gone at once', 900); // inside the one-second window
  const marked = { rows: rows(), window: text('#window'), waiting: text('#waiting') };
  await until(() => text('#window') === 'closed', 'the action window closed');
  click('#mark');
  remove(0);
  await until(() => text('#waiting') === '1', 'the removal kept back');
  const unmarked = { rows: rows(), hold: text('#hold') };
  stage.querySelector('#rows').dispatchEvent(new PointerEvent('pointerleave'));
  await until(() => rows() === 'Eggs,Tea', 'Bread gone once the hold is released');
  const ok = marked.window === 'open' && marked.waiting === '0'
    && unmarked.rows === 'Bread removed, kept by the hold,Eggs,Tea' && unmarked.hold === 'on';
  return { ok, marked, unmarked };
}
