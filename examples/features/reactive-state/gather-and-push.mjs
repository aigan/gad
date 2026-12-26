// No request waterfall. A board names two lists, and each list names its items: three levels.
// Left, the kinds declare plain relations and the hub pushes the referents with the board.
// Right, the same relations say push: false, so the tab has to ask, level by level.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { track, need } from '../../../gad/track.mjs';
import { Link } from '../../../gad/link.mjs';
import { make_world } from '../../lib/world.mjs';
import { in_memory } from '../../lib/in-memory.mjs';

const DOCS = [
  { kind: 'board', key: 'main', data: { lists: ['l1', 'l2'] } },
  { kind: 'list', key: 'l1', data: { items: ['i1', 'i2'] } },
  { kind: 'list', key: 'l2', data: { items: ['i3'] } },
  ...['Milk', 'Bread', 'Stamps'].map((name, i) => ({ kind: 'item', key: `i${i + 1}`, data: { name } })),
];

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function side(stage, id, push) {
  class Item extends Doc { static kind = 'item'; }
  class List extends Doc { static kind = 'list'; static relations = { items: { kind: 'item', many: true, push } }; }
  class Board extends Doc { static kind = 'board'; static relations = { lists: { kind: 'list', many: true, push } }; }
  const world = make_world({ kinds: [Board, List, Item], docs: DOCS });   // the hub is given the kinds' relations

  // A tab made by hand, on a hub that takes 0.2 s per message, with its `sub` messages counted.
  // A round trip is counted for each batch of subs sent after something was received.
  const store = new Store().register(Board, List, Item);
  const { transport } = in_memory(world.hub, { actor: 'user:ann', delay: () => 200 });
  let subs = 0, trips = 0, answered = true;
  const counted = ({ on_message, on_close }) => {
    const conn = transport({ on_message: (msg) => { answered = true; on_message(msg); }, on_close });
    return { close: conn.close, send: (msg) => {
      if (msg.type === 'sub') { subs++; if (answered) trips++; answered = false; }
      conn.send(msg);
    } };
  };
  const link = new Link({ store, transport: counted, tab: id }).start();

  const host = stage.querySelector(`#${id} .view`);
  let view = null;
  return {
    load() {
      const t0 = performance.now();
      view ??= track(host, () => {
        // Each need() reads every value before it decides, so one level is asked for in one go.
        const [lists] = need(store.doc('board', 'main').lists);
        const items = need(...lists.map((list) => list.items));
        host.textContent = items.map((of_list) => of_list.map((item) => item.data.name).join(', ')).join(' | ');
        stage.querySelector(`#${id} .cost`).textContent = `${plural(subs, 'sub')} in ${plural(trips, 'round trip')}`;
        stage.querySelector(`#${id} .took`).textContent = Math.round(performance.now() - t0);
      });
    },
    stop() { view?.disconnect(); link.stop(); },
  };
}

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="load">Load both boards (slow hub: 0.2 s a message)</button></div>
    <div class="tabs">
      <section class="tab" id="pushed"><h4>relations pushed</h4><p class="view muted">not loaded</p>
        <p><output class="cost"></output> · <output class="took"></output> ms</p></section>
      <section class="tab" id="asked"><h4>push: false</h4><p class="view muted">not loaded</p>
        <p><output class="cost"></output> · <output class="took"></output> ms</p></section></div>`;
  const sides = [side(stage, 'pushed', true), side(stage, 'asked', false)];
  stage.querySelector('#load').onclick = () => { for (const each of sides) each.load(); };
  return () => { for (const each of sides) each.stop(); };
}

export async function check(stage, { click, text, until }) {
  click('#load');
  const all = 'Milk, Bread | Stamps';
  await until(() => text('#pushed .view') === all && text('#asked .view') === all, 'both boards drawn');
  const pushed = { cost: text('#pushed .cost'), ms: Number(text('#pushed .took')) };
  const asked = { cost: text('#asked .cost'), ms: Number(text('#asked .took')) };
  const ok = pushed.cost === '1 sub in 1 round trip' && asked.cost === '6 subs in 3 round trips' && pushed.ms < asked.ms;
  return { ok, pushed, asked };
}
