// A list that draws a collection's rows, written by the page: gad ships no such element, and
// list_rows below is the whole of one. It keys rows by id, shows each row's tag, holds the rows
// still while the pointer or the focus is in the list, and counts and accepts what waits.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }
const ref = (key) => ({ kind: 'item', key });

/** Draws the collection `list()` returns into `host`, each row as `label(doc)`. Returns what stops it. */
function list_rows(host, list, label) {
  host.innerHTML = '<ul tabindex="0" aria-label="Items"></ul><p class="muted"><output>0</output> waiting <button>Acknowledge</button></p>';
  const [ul, output, button] = ['ul', 'output', 'button'].map((tag) => host.querySelector(tag));
  const viewer = list().viewer();
  ul.onpointerenter = ul.onfocus = () => viewer.hold();
  ul.onpointerleave = ul.onblur = () => viewer.release();
  button.onclick = () => {
    for (const row of list().combined().rows) row.doc.acknowledge(); // each member's own change
    list().acknowledge();                                            // and the membership
  };
  const made = new Map(); // row id → its <li>, so a row keeps its element
  const view = track(ul, () => {
    const shown = list().combined(viewer);
    if (!shown) return;
    ul.replaceChildren(...shown.rows.map((row) => {
      if (!made.has(row.id)) made.set(row.id, document.createElement('li'));
      return Object.assign(made.get(row.id), { textContent: `${label(row.doc)} ${row.tag}` });
    }));
    // What waits: changes the hold keeps back, and rows drawn with a tag the reader has not accepted.
    const waiting = shown.held + shown.rows.filter((row) => row.tag !== 'current' && !row.held).length;
    output.textContent = waiting;
    button.disabled = waiting === 0;
  });
  return () => { view.disconnect(); viewer.dispose(); };
}

export default function demo(stage) {
  stage.innerHTML = `<div id="list"></div>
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
  const stop = list_rows(stage.querySelector('#list'), () => ann.store.doc('list', 'main'), (doc) => doc.data?.name ?? '…');

  // Bo's actions, run at the source as the hub runs them for a tab of his: two seconds after
  // the press, which leaves time to get into the list.
  const timers = [];
  const bo = (...action) => timers.push(setTimeout(() => world.source.run(...action, { actor: 'user:bo' }), 2000));
  stage.querySelector('#add').onclick = () => bo('add', 'list', 'main', { name: 'Tea' });
  stage.querySelector('#rename').onclick = () => bo('set', 'item', 'i1', { name: 'Oat milk' });

  return () => { timers.forEach(clearTimeout); stop(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const see = () => `${texts('#list li').join()} / ${text('#list output')}`;
  await until(() => see() === 'Milk current,Bread current / 0', 'two rows');
  click('#add');
  click('#rename');
  await until(() => text('#list output') === '2', 'two changes waiting');
  const waiting = see();
  click('Acknowledge');
  await until(() => text('#list output') === '0', 'the list accepted');
  const accepted = see();
  click('#add');
  stage.querySelector('#list ul').dispatchEvent(new PointerEvent('pointerenter')); // before Bo's change lands
  await until(() => text('#list output') === '1', 'one change kept back by the hold');
  const held = see();
  stage.querySelector('#list ul').dispatchEvent(new PointerEvent('pointerleave'));
  await until(() => texts('#list li').length === 4, 'the row shown after the hold');
  const ok = waiting === 'Oat milk changed,Bread current,Tea added / 2' && accepted === 'Oat milk current,Bread current,Tea current / 0'
    && held === accepted.replace('/ 0', '/ 1') && see() === 'Oat milk current,Bread current,Tea current,Tea added / 1';
  return { ok, waiting, accepted, held, released: see() };
}
