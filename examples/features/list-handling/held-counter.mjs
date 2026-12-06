// A count of waiting changes, for a slot the page reserves. The counter has a draw of its own
// that reads membership(viewer): the rows without their docs. It runs again when the count can
// change, and a change inside a member does not run it.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { h } from '../../lib/h.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }
const ref = (key) => ({ kind: 'item', key });

export default function demo(stage) {
  // The slot is in the page from the start, with its width set by the page's style sheet.
  stage.innerHTML = `
    <p><span class="slot" id="slot">changes waiting: 0</span> <span class="muted">draws of the slot: <output id="slot-draws">0</output>
      · draws of the list: <output id="list-draws">0</output></span></p>
    <ul id="rows" class="tab"></ul>
    <div class="row"><button id="add">In 2 s Bo adds an item</button><button id="rename">In 2 s Bo renames Milk</button></div>`;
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
  const list = () => ann.store.doc('list', 'main');

  const host = stage.querySelector('#rows');
  const viewer = list().viewer();
  host.onpointerenter = () => viewer.hold();
  host.onpointerleave = () => viewer.release();

  let slot_draws = 0;
  const slot = track(stage.querySelector('#slot'), (el) => {
    el.textContent = `changes waiting: ${list().membership(viewer)?.held ?? 0}`; // 0 until the list arrives, too
    stage.querySelector('#slot-draws').textContent = ++slot_draws;
  });
  let list_draws = 0;
  const rows = track(host, () => {
    const shown = list().combined(viewer);
    if (!shown) return;
    host.replaceChildren(...shown.rows.map((row) => h('li', { 'data-tag': row.tag }, row.doc.data?.name ?? '…')));
    stage.querySelector('#list-draws').textContent = ++list_draws;
  });

  // Bo's actions, run at the source as the hub runs them for a tab of his: two seconds after
  // the press, which leaves time to move the pointer onto the rows.
  const timers = [];
  const bo = (...action) => timers.push(setTimeout(() => world.source.run(...action, { actor: 'user:bo' }), 2000));
  const names = ['Oat milk', 'Soy milk', 'Milk'];
  let n = 0;
  stage.querySelector('#add').onclick = () => bo('add', 'list', 'main', { name: 'Tea' });
  stage.querySelector('#rename').onclick = () => bo('set', 'item', 'i1', { name: names[n++ % 3] });

  return () => { timers.forEach(clearTimeout); slot.disconnect(); rows.disconnect(); viewer.dispose(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const first = text('#slot'); // before anything arrived
  await until(() => texts('#rows li').join() === 'Milk,Bread', 'two rows');
  click('#add');
  stage.querySelector('#rows').dispatchEvent(new PointerEvent('pointerenter')); // before Bo's change lands
  await until(() => text('#slot') === 'changes waiting: 1', 'one change waiting');
  const before = { slot: Number(text('#slot-draws')), list: Number(text('#list-draws')) };
  click('#rename');
  await until(() => texts('#rows li')[0] === 'Oat milk', 'the rename drawn in the list');
  const after = { slot: Number(text('#slot-draws')), list: Number(text('#list-draws')), text: text('#slot') };
  stage.querySelector('#rows').dispatchEvent(new PointerEvent('pointerleave'));
  await until(() => text('#slot') === 'changes waiting: 0' && texts('#rows li').length === 3, 'the hold released');
  const ok = first === 'changes waiting: 0' && after.slot === before.slot && after.list === before.list + 1 && after.text === 'changes waiting: 1';
  return { ok, first, before, after };
}
