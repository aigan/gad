// No actions on a row that changed under the pointer. When another actor takes a member off the
// list, the row stays until the reader acknowledges the list, and its doc is held: can_act()
// gives the reason, so the row's button is off.
import { Doc, can_act } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }

export default function demo(stage) {
  stage.innerHTML = `
    <ul class="rows"></ul>
    <div class="row"><button class="drop">Bo takes Bread off the list</button><button class="ack">Got it</button></div>`;
  const refs = ['i1', 'i2'].map((key) => ({ kind: 'item', key }));
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { ...refs[0], data: { name: 'Milk', done: false } },
      { ...refs[1], data: { name: 'Bread', done: false } },
      { kind: 'list', key: 'main', data: {}, members: refs },
    ],
    actions: { list: { drop({ key }, tx) { tx.members(this, this.members.filter((member) => member.key !== key)); } } },
  });
  const { store } = world.tab('ann');
  const list = () => store.doc('list', 'main');

  const view = track(stage.querySelector('.rows'), (host) => {
    const shown = list().combined();   // one row per member, tagged current, added, removed, changed or new
    if (!shown || shown.rows.some((row) => !row.doc.data)) return;
    host.replaceChildren(...shown.rows.map((row) => {
      const why = can_act(row.doc);    // '' when an action may run now
      const li = document.createElement('li');
      li.dataset.tag = row.tag;
      const tick = Object.assign(document.createElement('button'), { textContent: `${row.doc.data.done ? '☑' : '☐'} ${row.doc.data.name}`, disabled: Boolean(why), title: why });
      tick.onclick = () => row.doc.action('set', { done: !row.doc.data.done }, { queue: true });
      li.append(tick, why ? ` ${why}` : '');
      return li;
    }));
    stage.querySelector('.ack').disabled = list().acknowledged;
  });

  // Run at the source as user:bo: to ann's tab, a change by somebody else.
  stage.querySelector('.drop').onclick = () => world.source.run('drop', 'list', 'main', { key: 'i2' }, { actor: 'user:bo' });
  stage.querySelector('.ack').onclick = () => list().acknowledge();

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, until }) {
  const rows = () => [...stage.querySelectorAll('.rows li')].map((li) => `${li.dataset.tag}${li.firstChild.disabled ? ' off' : ' on'}: ${li.textContent}`).join(' | ');
  const shows = (want, what) => until(() => rows() === want, what);
  await shows('current on: ☐ Milk | current on: ☐ Bread', 'two rows');
  click('.drop');
  await shows('current on: ☐ Milk | removed off: ☐ Bread it was removed from list#main', 'Bread struck and held');
  const held = rows();
  click('☐ Milk');           // the other row still takes actions
  await shows('current on: ☑ Milk | removed off: ☐ Bread it was removed from list#main', 'Milk ticked');
  click('.ack');
  await shows('current on: ☑ Milk', 'Bread gone after Got it');
  return { ok: true, held, after: rows() };
}
