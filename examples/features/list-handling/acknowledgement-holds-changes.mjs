// Acknowledgement holds others' changes. Bo's changes arrive and are marked; the list stays in
// state `changed` and its removed row stays in place until the reader accepts with one button.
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
    <p class="muted">list state: <output id="state"></output> · rows that wait: <output id="waiting"></output></p>
    <div class="row"><button id="change">Bo adds one item and removes another</button><button id="ack">Acknowledge</button></div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      { kind: 'item', key: 'i3', data: { name: 'Eggs' } },
      { kind: 'list', key: 'main', data: {}, members: ['i1', 'i2', 'i3'].map(ref) },
    ],
    actions: { list: {
      // Removes the second member and adds a new one at the end.
      swap({ name }, tx) { tx.members(this, [...this.members.filter((_, at) => at !== 1), tx.create('item', { name })]); },
    } },
  });
  const ann = world.tab('ann');
  const list = () => ann.store.doc('list', 'main');

  const host = stage.querySelector('#rows');
  const view = track(host, () => {
    const rows = list().combined()?.rows;
    if (!rows) return;
    host.replaceChildren(...rows.map(({ doc, tag }) => h('li', { 'data-tag': tag }, doc.data.name, h('small', { class: 'muted' }, ` ${tag}`))));
    stage.querySelector('#state').textContent = list().state;
    stage.querySelector('#waiting').textContent = rows.filter((row) => row.tag !== 'current').length;
    stage.querySelector('#ack').disabled = list().acknowledged;
  });

  // Bo's action, run at the source as the hub runs it for a tab of his.
  const names = ['Tea', 'Rice', 'Salt'];
  let n = 0;
  stage.querySelector('#change').onclick = () => world.source.run('swap', 'list', 'main', { name: names[n++ % 3] }, { actor: 'user:bo' });
  // One call accepts the whole list as it is now. A write, so it is made from a handler.
  stage.querySelector('#ack').onclick = () => list().acknowledge();

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const see = () => `${texts('#rows li').join()} / ${text('#state')} / ${text('#waiting')}`;
  await until(() => see() === 'Milk current,Bread current,Eggs current / normal / 0', 'the seeded list');
  click('#change');
  await until(() => text('#waiting') === '2', 'two rows waiting');
  const once = see();
  click('#change');
  await until(() => text('#waiting') === '4', 'four rows waiting');
  const twice = see();
  click('#ack');
  await until(() => text('#state') === 'normal', 'the acknowledged list');
  const accepted = see();
  const ok = once === 'Milk current,Bread removed,Eggs current,Tea added / changed / 2'
    && twice === 'Milk current,Bread removed,Eggs removed,Tea added,Rice added / changed / 4'
    && accepted === 'Milk current,Tea current,Rice current / normal / 0';
  return { ok, once, twice, accepted };
}
