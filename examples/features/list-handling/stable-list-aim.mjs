// What gad keeps so a list can hold still: the list the source has now, the list this reader
// accepted, and a hold for this reader. The rows are drawn from all three. Here the page holds
// while the pointer is over the rows.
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
    <p class="muted">the source's list: <output id="current"></output></p>
    <p class="muted">the list ann accepted: <output id="accepted"></output></p>
    <p class="muted">ann's hold: <output id="hold"></output> · changes it keeps back: <output id="waiting"></output></p>
    <ul id="rows" class="tab"></ul>
    <div class="row"><button id="add">In 2 s Bo adds an item</button><button id="drop">In 2 s Bo removes the first item</button>
      <button id="ack">Acknowledge</button></div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'Milk', data: {} },
      { kind: 'item', key: 'Bread', data: {} },
      { kind: 'item', key: 'Eggs', data: {} },
      { kind: 'list', key: 'main', data: {}, members: ['Milk', 'Bread', 'Eggs'].map(ref) },
    ],
    actions: { list: {
      add({ key }, tx) { tx.members(this, [...this.members, tx.create('item', {}, key)]); },
      drop(_, tx) { tx.members(this, this.members.slice(1)); },
    } },
  });
  const ann = world.tab('ann');
  const list = () => ann.store.doc('list', 'main');

  const host = stage.querySelector('#rows');
  const viewer = list().viewer(); // one reader's hold on this list
  host.onpointerenter = () => viewer.hold();
  host.onpointerleave = () => viewer.release();
  const keys = (members) => members.map((m) => m.key).join(' ');
  const view = track(host, () => {
    const shown = list().combined(viewer);
    if (!shown) return;
    stage.querySelector('#current').textContent = keys(list().members);
    stage.querySelector('#accepted').textContent = keys(list().acknowledged ? list().members : list().old_members);
    stage.querySelector('#hold').textContent = viewer.holding ? 'on' : 'off';
    stage.querySelector('#waiting').textContent = shown.held;
    host.replaceChildren(...shown.rows.map((row) => h('li', { 'data-tag': row.tag }, row.doc.key, h('small', { class: 'muted' }, ` ${row.tag}`))));
  });

  // Bo's actions, run at the source as the hub runs them for a tab of his: two seconds after
  // the press, which leaves time to move the pointer onto the rows.
  const timers = [];
  const bo = (name, params) => timers.push(setTimeout(() => world.source.run(name, 'list', 'main', params, { actor: 'user:bo' }), 2000));
  const more = ['Tea', 'Rice', 'Salt', 'Oil'];
  let n = 0;
  stage.querySelector('#add').onclick = () => bo('add', { key: more[n++] ?? `New${n}` });
  stage.querySelector('#drop').onclick = () => bo('drop', {});
  stage.querySelector('#ack').onclick = () => list().acknowledge();

  return () => { timers.forEach(clearTimeout); view.disconnect(); viewer.dispose(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const see = () => ({ current: text('#current'), accepted: text('#accepted'), rows: texts('#rows li').join(), waiting: text('#waiting'), hold: text('#hold') });
  const pointer = (kind) => stage.querySelector('#rows').dispatchEvent(new PointerEvent(kind));
  await until(() => text('#current') === 'Milk Bread Eggs', 'the seeded list');
  click('#add');
  click('#drop');
  pointer('pointerenter'); // onto the rows before Bo's changes land
  await until(() => text('#current') === 'Bread Eggs Tea' && text('#waiting') === '2', 'both changes kept back');
  const held = see();
  pointer('pointerleave');
  await until(() => text('#hold') === 'off', 'the hold released');
  const released = see();
  click('#ack');
  await until(() => text('#accepted') === 'Bread Eggs Tea', 'the list accepted');
  const accepted = see();
  const ok = held.accepted === 'Milk Bread Eggs' && held.rows === 'Milk removed,Bread current,Eggs current' && held.hold === 'on'
    && released.rows === 'Milk removed,Bread current,Eggs current,Tea added' && released.waiting === '0' && released.accepted === 'Milk Bread Eggs'
    && accepted.rows === 'Bread current,Eggs current,Tea current';
  return { ok, held, released, accepted };
}
