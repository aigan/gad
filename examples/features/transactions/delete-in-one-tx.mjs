// Delete arrives with its list change. The action removes the item and takes it off the list in
// one transaction, so the tx that says the item is gone also carries the list's new members.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <ul class="rows"></ul>
    <p class="muted">draws where the list named an item that was gone: <output class="orphans">0</output></p>`;
  const refs = ['i1', 'i2', 'i3'].map((key) => ({ kind: 'item', key }));
  const world = make_world({
    kinds: [Item, List],
    docs: [
      ...['Milk', 'Bread', 'Eggs'].map((name, i) => ({ ...refs[i], data: { name } })),
      { kind: 'list', key: 'main', data: {}, members: refs },
    ],
    actions: { list: { drop({ key }, tx) {
      tx.remove({ kind: 'item', key });
      tx.members(this, this.members.filter((member) => member.key !== key));
    } } },
  });
  const { store } = world.tab('ann');
  const list = () => store.doc('list', 'main');

  let orphans = 0;
  const view = track(stage.querySelector('.rows'), (host) => {
    const docs = list().member_docs;
    if (!docs || docs.some((doc) => !doc.data && !doc.gone)) return;
    if (docs.some((doc) => doc.gone)) orphans += 1; // would be a row with nothing to show
    host.replaceChildren(...docs.filter((doc) => !doc.gone).map((doc) => {
      const li = Object.assign(document.createElement('li'), { textContent: `${doc.data.name} ` });
      const button = Object.assign(document.createElement('button'), { textContent: `Delete ${doc.data.name}` });
      button.onclick = () => list().action('drop', { key: doc.key }, { queue: true });
      li.append(button);
      return li;
    }));
    stage.querySelector('.orphans').textContent = orphans;
  });

  // A second connection, read by hand, to show each tx as the hub sends it.
  let ready = false;
  const say = (c) => `${c.kind}/${c.key} ${c.gone ? 'gone' : `members ${c.members.map((member) => member.key).join(' ')}`}`;
  const wire = world.hub().connect({ actor: 'user:wire', send(msg) {
    if (msg.type === 'ready') ready = true;
    else if (ready && msg.type === 'tx') log(`tx ${msg.ver_g}: ${msg.changes.map(say).join(', ')}`);
  } });
  wire.receive({ type: 'sub', id: 1, kind: 'list', key: 'main' });

  return () => { view.disconnect(); wire.close(); world.stop(); };
}

export async function check(stage, { click, text, texts, until, lines }) {
  const names = () => texts('.rows li').map((row) => row.split(' ')[0]).join(' ');
  await until(() => names() === 'Milk Bread Eggs', 'three rows');
  click('Delete Bread');
  await until(() => names() === 'Milk Eggs', 'Bread gone from the list');
  await until(() => lines().length === 1, 'the tx on the second connection');
  const saw = { names: names(), orphans: text('.orphans'), lines: lines() };
  return { ok: saw.orphans === '0' && saw.lines[0] === 'tx 2: item/i2 gone, list/main members i1 i3', ...saw };
}
