// A collection's order is the source's. Tabs draw the members in the order they were sent; a new
// order is the source writing the list again, and a tab that reconnects resumes the same order.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }
const ref = (key) => ({ kind: 'item', key });

export default function demo(stage) {
  stage.innerHTML = `
    <div class="tabs">
      <section class="tab"><h4>ann</h4><p id="ann"></p>
        <p class="muted">connections so far: <output id="conns"></output> · docs live: <output id="live"></output> of 4</p></section>
      <section class="tab"><h4>bo</h4><p id="bo"></p></section>
    </div>
    <div class="row"><button id="reverse">The source reverses the list</button>
      <button id="drop">Ann's tab loses its connection</button></div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      { kind: 'item', key: 'i3', data: { name: 'Eggs' } },
      { kind: 'list', key: 'main', data: {}, members: ['i1', 'i2', 'i3'].map(ref) },
    ],
  });
  const ann = world.tab('ann');
  const bo = world.tab('bo');

  // No tab sorts: member_docs is the members in the order the source sent them.
  const draw = (tab, host) => track(host, () => {
    const docs = tab.store.doc('list', 'main').member_docs ?? [];
    host.textContent = docs.map((doc) => doc.data?.name ?? '…').join(' · ');
  });
  const views = [draw(ann, stage.querySelector('#ann')), draw(bo, stage.querySelector('#bo'))];
  // A doc is live once the hub has sent it or confirmed the version the tab holds.
  views.push(track(stage.querySelector('#live'), () => {
    const list = ann.store.doc('list', 'main');
    stage.querySelector('#live').textContent = [list, ...(list.member_docs ?? [])].filter((doc) => doc.live).length;
    stage.querySelector('#conns').textContent = ann.conns.length;
  }));

  // The source writes the whole list in its new order. No tab is asked.
  stage.querySelector('#reverse').onclick = () => {
    const members = [...world.source.view('list', 'main').members].reverse();
    world.source.commit([{ kind: 'list', key: 'main', members }]);
  };
  stage.querySelector('#drop').onclick = () => ann.drop();

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const both = (order) => () => text('#ann') === order && text('#bo') === order;
  await until(both('Milk · Bread · Eggs'), 'the seeded order in both tabs');
  click('#reverse');
  await until(both('Eggs · Bread · Milk'), 'the reversed order in both tabs');
  click('#drop');
  await until(() => text('#conns') === '2' && text('#live') === '4', 'ann connected again and every doc confirmed');
  const resumed = text('#ann');
  click('#reverse');
  await until(both('Milk · Bread · Eggs'), 'the order following the source after the reconnect');
  return { ok: resumed === 'Eggs · Bread · Milk', resumed };
}
