// Changes deferred while the reader is in the list. The page tells the viewer when the pointer
// or the focus enters and leaves; gad has no element that does. While the viewer holds, the rows
// the reader saw stay as they were, in their order, and `held` counts what is kept back.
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
    <ul id="rows" class="tab" tabindex="0" aria-label="Shopping list"></ul>
    <p><output id="waiting">0</output> updates waiting</p>
    <div class="row"><button id="add">In 2 s Bo adds an item</button><button id="drop">In 2 s Bo removes the first item</button>
      <button id="reverse">In 2 s Bo reverses the list</button></div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      { kind: 'item', key: 'i3', data: { name: 'Eggs' } },
      { kind: 'list', key: 'main', data: {}, members: ['i1', 'i2', 'i3'].map(ref) },
    ],
    actions: { list: {
      add({ name }, tx) { tx.members(this, [...this.members, tx.create('item', { name })]); },
      drop(_, tx) { tx.members(this, this.members.slice(1)); },
      reverse(_, tx) { tx.members(this, [...this.members].reverse()); },
    } },
  });
  const ann = world.tab('ann');
  const list = () => ann.store.doc('list', 'main');

  // The reader is in the list while the pointer is over it or the focus is inside it.
  const host = stage.querySelector('#rows');
  const viewer = list().viewer();
  const inside = () => host.matches(':hover') || host.contains(document.activeElement);
  const follow = () => (inside() ? viewer.hold() : viewer.release());
  for (const type of ['pointerenter', 'pointerleave', 'focusin', 'focusout']) host.addEventListener(type, () => setTimeout(follow));

  const view = track(host, () => {
    const shown = list().combined(viewer);
    if (!shown) return;
    // row.held: a row that left while the viewer held, kept where it was.
    host.replaceChildren(...shown.rows.map((row) => h('li', { 'data-tag': row.tag }, row.doc.data?.name ?? '…',
      h('small', { class: 'muted' }, row.held ? ` ${row.tag}, kept by the hold` : ` ${row.tag}`))));
    stage.querySelector('#waiting').textContent = shown.held;
  });

  // Bo's actions, run at the source as the hub runs them for a tab of his: two seconds after
  // the press, which leaves time to get into the list.
  const timers = [];
  const bo = (name, params = {}) => () => timers.push(setTimeout(() => world.source.run(name, 'list', 'main', params, { actor: 'user:bo' }), 2000));
  stage.querySelector('#add').onclick = bo('add', { name: 'Tea' });
  stage.querySelector('#drop').onclick = bo('drop');
  stage.querySelector('#reverse').onclick = bo('reverse');

  return () => { timers.forEach(clearTimeout); view.disconnect(); viewer.dispose(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const rows = () => texts('#rows li').join();
  await until(() => rows() === 'Milk current,Bread current,Eggs current', 'three rows');
  click('#add');
  stage.querySelector('#rows').focus(); // into the list before Bo's change lands
  await until(() => text('#waiting') === '1', 'the addition kept back');
  click('#drop');
  await until(() => text('#waiting') === '2', 'the removal kept back');
  click('#reverse');
  await until(() => text('#waiting') === '4', 'the new order kept back');
  const held = rows();
  stage.querySelector('#rows').blur();
  await until(() => text('#waiting') === '0', 'the hold released');
  const released = rows();
  const ok = held === 'Milk removed, kept by the hold,Bread current,Eggs current'
    && released === 'Milk removed,Tea added,Eggs current,Bread current';
  return { ok, held, released };
}
