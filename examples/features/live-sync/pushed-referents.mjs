// Data sent before it is asked for. A list names its items in a relation. The hub sends the items
// with the list, each marked pushed, so the draw that reads them next asks for nothing. Declared
// `push: false`, the relation leaves each item to be asked for by itself.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { tap, line } from './wire.mjs';

const DOCS = [
  { kind: 'list', key: 'main', data: { items: ['i1', 'i2', 'i3'] } },
  { kind: 'item', key: 'i1', data: { name: 'Milk' } },
  { kind: 'item', key: 'i2', data: { name: 'Bread' } },
  { kind: 'item', key: 'i3', data: { name: 'Eggs' } },
];

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <label class="row"><input type="checkbox" id="thin"> declare the relation <code>push: false</code> and load again</label>
    <ul id="items"></ul>
    <p class="muted">sent sub: <output id="sub">0</output> · received tx: <output id="tx">0</output></p>`;
  const host = stage.querySelector('#items');
  let world, view;

  const load = (push) => {
    view?.disconnect();
    world?.stop();
    // The relation is declared on the kind. The page reads it, and so does the hub (make_world
    // hands it relations_of(Kind)), which is how the hub knows what a list names.
    class Item extends Doc { static kind = 'item'; }
    class List extends Doc { static kind = 'list'; static relations = { items: { kind: 'item', many: true, push } }; }
    world = make_world({ kinds: [Item, List], docs: DOCS });
    const count = { sub: 0, tx: 0 };
    const ann = tap(world.tab('ann', { start: false }), (dir, msg) => {
      if (msg.type in count) stage.querySelector(`#${msg.type}`).textContent = ++count[msg.type];
      log(line(dir, msg));
    });
    host.replaceChildren();
    stage.querySelector('#sub').textContent = stage.querySelector('#tx').textContent = 0;
    // `list.items` is the relation: the item docs, or undefined until every one has its data.
    view = track(host, () => {
      const [items] = need(ann.store.doc('list', 'main').items);
      host.replaceChildren(...items.map((item) => Object.assign(document.createElement('li'), { textContent: item.data.name })));
    });
  };
  load(true);
  stage.querySelector('#thin').onchange = (event) => { log(`— push: ${!event.target.checked} —`); load(!event.target.checked); };

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until, sleep, lines }) {
  const seen = () => `${texts('#items li').join(', ')} · sub ${text('#sub')} tx ${text('#tx')}`;
  await until(() => texts('#items li').length === 3, 'the list drawn with pushed items');
  await sleep(100);
  const pushed = seen();
  const one_tx = lines().find((l) => l.startsWith('← tx'));
  click('#thin');
  await until(() => texts('#items li').length === 3 && text('#sub') === '4', 'the list drawn, each item asked for');
  await sleep(100);
  const asked = seen();
  const ok = pushed === 'Milk, Bread, Eggs · sub 1 tx 1' && asked === 'Milk, Bread, Eggs · sub 4 tx 4'
    && ['list/main', 'item/i1 pushed', 'item/i2 pushed', 'item/i3 pushed'].every((part) => one_tx.includes(part));
  return { ok, pushed, asked, one_tx };
}
