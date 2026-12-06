// The accepted list is kept until acknowledged. The first change by another agent sets aside
// the list this reader had accepted (old_members). Later changes move `members` only.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }
const ref = (key) => ({ kind: 'item', key });

export default function demo(stage) {
  stage.innerHTML = `
    <p>the source's list (<code>members</code>): <output id="current"></output></p>
    <p>the list this reader accepted: <output id="accepted"></output></p>
    <p class="muted">acknowledged: <output id="acked"></output></p>
    <div class="row"><button id="add">Bo adds an item</button><button id="drop">Bo removes the first item</button>
      <button id="ack">Acknowledge</button></div>`;
  let next = 3;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: {} },
      { kind: 'item', key: 'i2', data: {} },
      { kind: 'list', key: 'main', data: {}, members: ['i1', 'i2'].map(ref) },
    ],
    actions: { list: {
      add(_, tx) { tx.members(this, [...this.members, tx.create('item', {}, `i${next++}`)]); },
      drop(_, tx) { tx.members(this, this.members.slice(1)); },
    } },
  });
  const ann = world.tab('ann');
  const list = () => ann.store.doc('list', 'main');

  const host = stage.querySelector('#current');
  const keys = (members) => members.map((m) => m.key).join(' ');
  const view = track(host, () => {
    const { members, old_members, acknowledged } = list();
    if (!members) return;
    host.textContent = keys(members);
    // While the list is acknowledged, what the reader accepted is the list itself.
    stage.querySelector('#accepted').textContent = keys(acknowledged ? members : old_members);
    stage.querySelector('#acked').textContent = acknowledged;
  });

  // Bo's actions, run at the source as the hub runs them for a tab of his.
  const bo = (name) => () => world.source.run(name, 'list', 'main', {}, { actor: 'user:bo' });
  stage.querySelector('#add').onclick = bo('add');
  stage.querySelector('#drop').onclick = bo('drop');
  stage.querySelector('#ack').onclick = () => list().acknowledge();

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const see = () => `${text('#current')} / ${text('#accepted')} / ${text('#acked')}`;
  await until(() => see() === 'i1 i2 / i1 i2 / true', 'the seeded list');
  const after = [];
  for (const [button, current] of [['#add', 'i1 i2 i3'], ['#drop', 'i2 i3'], ['#add', 'i2 i3 i4']]) {
    click(button);
    await until(() => text('#current') === current, `members ${current}`);
    after.push(see());
  }
  click('#ack');
  await until(() => text('#acked') === 'true', 'the acknowledgement');
  after.push(see());
  const want = ['i1 i2 i3 / i1 i2 / false', 'i2 i3 / i1 i2 / false', 'i2 i3 i4 / i1 i2 / false', 'i2 i3 i4 / i2 i3 i4 / true'];
  return { ok: after.join('|') === want.join('|'), after };
}
