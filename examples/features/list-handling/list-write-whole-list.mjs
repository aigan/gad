// A list write sends the whole list. Each action below hands tx.members the complete new list,
// and the hub sends that list whole to every reader: the log shows what one reader is sent.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }
const ref = (key) => ({ kind: 'item', key });

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <p id="rows"></p>
    <div class="row"><button id="add">Add</button><button id="drop">Remove last</button><button id="reverse">Reverse</button></div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      { kind: 'list', key: 'main', data: {}, members: ['i1', 'i2'].map(ref) },
    ],
    // `this.members` is the list as the source holds it. Every action writes all of the new one.
    actions: { list: {
      add({ name }, tx) { tx.members(this, [...this.members, tx.create('item', { name })]); },
      drop(_, tx) { tx.members(this, this.members.slice(0, -1)); },
      reverse(_, tx) { tx.members(this, [...this.members].reverse()); },
    } },
  });
  const ann = world.tab('ann');
  const list = () => ann.store.doc('list', 'main');

  const host = stage.querySelector('#rows');
  const view = track(host, () => {
    host.textContent = (list().member_docs ?? []).map((doc) => doc.data?.name ?? '…').join(' · ');
  });

  // A second connection to the hub, by hand, to print what a reader of the list is sent.
  const wire = world.hub().connect({ actor: 'user:wire', send(msg) {
    for (const change of msg.changes ?? []) if (change.members) log(`tx ${msg.ver_g} members: ${change.members.map((m) => m.key).join(' ')}`);
  } });
  wire.receive({ type: 'sub', id: 1, kind: 'list', key: 'main' });

  // Queued: a second press waits for the first one's answer, and so for the list it made.
  const act = (name, params = {}) => list().action(name, params, { queue: true });
  stage.querySelector('#add').onclick = () => act('add', { name: 'Eggs' });
  stage.querySelector('#drop').onclick = () => act('drop');
  stage.querySelector('#reverse').onclick = () => act('reverse');

  return () => { view.disconnect(); wire.close(); world.stop(); };
}

export async function check(stage, { click, text, until, lines }) {
  await until(() => text('#rows') === 'Milk · Bread' && lines().length === 1, 'the list and its first line');
  click('#add');
  await until(() => text('#rows') === 'Milk · Bread · Eggs', 'the added row');
  click('#reverse');
  await until(() => text('#rows') === 'Eggs · Bread · Milk', 'the reversed rows');
  click('#drop');
  await until(() => text('#rows') === 'Eggs · Bread' && lines().length === 4, 'the last row removed');
  const sent = lines().map((line) => line.replace(/^tx \d+ /, ''));
  const want = ['members: i1 i2', 'members: i1 i2 item-1', 'members: item-1 i2 i1', 'members: item-1 i2'];
  return { ok: sent.join('|') === want.join('|'), lines: lines() };
}
