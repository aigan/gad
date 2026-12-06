// View state without a URL: a local doc holds each tab's filter, a computed value names it, and
// a latch holds the picked row. None of the three is sent to the hub; the counter is every
// message the two tabs' links send.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { in_memory } from '../../lib/in-memory.mjs';
import { make_world } from '../../lib/world.mjs';

class List extends Doc {
  static kind = 'list';
  // A latch takes the first live value and holds it: later data does not move the reader's choice.
  get picked() { return this.latch('picked', () => this.data?.suggested); }
}
class View extends Doc {
  static kind = 'view';
  static computed = { label() { return this.data.open_only ? 'open only' : 'all'; } };
}
const ITEMS = [{ name: 'Milk', done: false }, { name: 'Bread', done: true }, { name: 'Eggs', done: false }];

export default function demo(stage) {
  stage.innerHTML = `
    <p class="muted">messages sent to the hub: <output class="value" id="sent">0</output></p>
    <div class="row"><button id="suggest">The source suggests Eggs</button></div>
    <div class="tabs"></div>`;
  const world = make_world({ kinds: [List, View], docs: [{ kind: 'list', key: 'main', data: { items: ITEMS, suggested: 'Bread' } }] });
  const sent = stage.querySelector('#sent');
  stage.querySelector('#suggest').onclick = () => world.source.commit([{ kind: 'list', key: 'main', patch: { suggested: 'Eggs' } }]);

  function open(name) {
    // The tab's transport, wrapped so that each message it sends is counted.
    const { transport } = in_memory(world.hub, { actor: `user:${name}` });
    const counted = (handlers) => {
      const conn = transport(handlers);
      return { ...conn, send(msg) { sent.textContent = Number(sent.textContent) + 1; conn.send(msg); } };
    };
    const tab = world.tab(name, { transport: counted });
    const host = Object.assign(document.createElement('section'), { className: 'tab', id: name });
    host.innerHTML = `<h4>${name}</h4><label><input type="checkbox"> Open only</label>
      <p class="muted">showing: <output class="label"></output> · suggested: <output class="suggested"></output></p><ul></ul>`;
    stage.querySelector('.tabs').append(host);
    // The local doc: this store holds it for this tab alone, and no source feeds it.
    const view = tab.store.local('view', 'main', { open_only: false });
    host.querySelector('input').onchange = (event) => tab.store.apply(view, { data: { open_only: event.target.checked } });
    return track(host, () => {
      const list = tab.store.doc('list', 'main');
      const [data] = need(list.data);
      host.querySelector('.label').textContent = view.label;
      host.querySelector('.suggested').textContent = data.suggested;
      host.querySelector('ul').replaceChildren(...data.items.filter((item) => !view.data.open_only || !item.done).map((item) => {
        const row = Object.assign(document.createElement('button'), { textContent: `${list.picked === item.name ? '▶ ' : ''}${item.name}` });
        row.onclick = () => list.latch_set('picked', item.name); // the reader's choice replaces the latched value
        const li = document.createElement('li');
        li.append(row);
        return li;
      }));
    });
  }
  const views = [open('ann'), open('bo')];
  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until, sleep }) {
  const rows = (name) => texts(`#${name} li`).join(', ');
  await until(() => rows('ann') === 'Milk, ▶ Bread, Eggs' && rows('bo') === 'Milk, ▶ Bread, Eggs', 'both tabs drawn with the suggested row picked');
  const before = text('#sent'); // what connecting and subscribing took
  click('#ann input');
  await until(() => rows('ann') === 'Milk, Eggs', 'ann filtered');
  const filtered = { ann: rows('ann'), ann_label: text('#ann .label'), bo: rows('bo'), bo_label: text('#bo .label') };
  click('#ann input');
  await until(() => rows('ann') === 'Milk, ▶ Bread, Eggs', 'ann unfiltered');
  click('Milk'); // the first button with this label: ann's
  await until(() => rows('ann') === '▶ Milk, Bread, Eggs', 'ann picked Milk');
  click('#suggest');
  await until(() => text('#ann .suggested') === 'Eggs' && text('#bo .suggested') === 'Eggs', 'the suggestion in both tabs');
  await sleep(100); // long enough for a message to have been counted, had one been sent
  const held = { ann: rows('ann'), bo: rows('bo'), sent: text('#sent') };
  const ok = Number(before) > 0 && filtered.ann_label === 'open only' && filtered.bo === 'Milk, ▶ Bread, Eggs' && filtered.bo_label === 'all'
    && held.ann === '▶ Milk, Bread, Eggs' && held.bo === 'Milk, ▶ Bread, Eggs' && held.sent === before;
  return { ok, before, filtered, held };
}
