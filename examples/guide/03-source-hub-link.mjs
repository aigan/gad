// Step 3: a source, a hub and a link. The item moves out of the page: a source owns it, a hub
// serves it, and a link keeps the store's copy current. The draw is the draw of step 1.
import { Doc } from '../../gad/doc.mjs';
import { Store } from '../../gad/store.mjs';
import { Hub, Source } from '../../gad/hub.mjs';
import { Link } from '../../gad/link.mjs';
import { track } from '../../gad/track.mjs';
import { in_memory } from '../lib/in-memory.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <p class="hops"><span id="source"></span> → <span id="hub"></span> → <span id="link"></span>
      → <span id="store"></span> → <span id="draw"></span></p>
    <p class="value" id="item"></p>
    <div class="row"><button id="commit">The source commits a change</button></div>`;
  // Writes a box of the diagram, and flashes it when what it says changed.
  const put = (id, text) => {
    const box = stage.querySelector(id);
    if (box.textContent !== text) box.animate([{ background: 'var(--accent)' }, {}], 900);
    box.textContent = text;
  };

  // The source owns the docs. On a real system it runs on a server.
  const source = new Source({ owner: 'shop', ver_base: 'A', ver_g: 1,
    docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk', done: false } }] });
  // The hub serves the source's docs to every page that connects. `auto` makes it answer by itself.
  const hub = new Hub({ ver_base: 'H1', sources: [source], auto: true });

  // The page's side: a store, and a link that fills it from the hub. Here the hub is in the
  // page and each message takes 0.3 s; a real page passes websocket_transport(url) instead.
  const store = new Store().register(Item);
  const wire = in_memory(() => hub, { actor: 'user:ann', delay: () => 300 });
  let received = 0;
  let stopped = false;                                 // Reset stops this run; a message still on its way is dropped
  const transport = ({ on_message, on_close }) => {   // the same transport, with every message logged
    const conn = wire.transport({ on_close, on_message(msg) {
      if (stopped) return;
      log('hub → link:', msg.type);
      received += 1;
      on_message(msg);
      show();
    } });
    return { send(msg) { log('link → hub:', msg.type); conn.send(msg); }, close: () => conn.close() };
  };
  const link = new Link({ store, transport, tab: 'ann' });

  const show = () => {
    put('#source', `source: ${source.docs.get('item/i1').data.name}, transaction ${source.ver_g}`);
    put('#hub', `hub: ${hub.conns.size} connected`);
    put('#link', `link: ${received} received`);
  };
  show();
  link.start();

  // The draw asks the store for the doc by kind and key. The first time, that makes the link
  // subscribe to it. Until the answer comes the doc has no data.
  const host = stage.querySelector('#item');
  let draws = 0;
  const view = track(host, () => {
    const item = store.doc('item', 'i1');
    host.textContent = item.data ? `${item.data.done ? '☑' : '☐'} ${item.data.name}` : '(not here yet)';
    put('#store', `store: item#i1 at transaction ${item.version?.ver_g ?? 'none'}`);
    put('#draw', `draws: ${++draws}`);
  });

  // The owner changes its own data. Nothing in the page asks for it; the hub passes it on.
  stage.querySelector('#commit').onclick = () => {
    const name = source.docs.get('item/i1').data.name === 'Milk' ? 'Oat milk' : 'Milk';
    source.commit([{ kind: 'item', key: 'i1', patch: { name } }]);
    show();
  };

  return () => { stopped = true; view.disconnect(); link.stop(); };
}

export async function check(stage, { click, text, until, lines }) {
  const first = { item: text('#item'), store: text('#store'), draws: text('#draw') };
  await until(() => text('#item') === '☐ Milk', 'the item from the source');
  const read = { store: text('#store'), draws: text('#draw'), hub: text('#hub'), lines: lines() };
  click('#commit');
  const ahead = { source: text('#source'), item: text('#item') };   // the source has it, the page not yet
  await until(() => text('#item') === '☐ Oat milk', 'the commit drawn');
  const after = { store: text('#store'), draws: text('#draw'), link: text('#link'), last: lines().at(-1),
    flashing: stage.querySelector('#store').getAnimations().length };   // the box that changed is flashing
  const ok = first.item === '(not here yet)' && first.store === 'store: item#i1 at transaction none' && first.draws === 'draws: 1'
    && read.store === 'store: item#i1 at transaction 1' && read.draws === 'draws: 2' && read.hub === 'hub: 1 connected'
    && read.lines.join('|') === 'hub → link: welcome|link → hub: sub|hub → link: tx|hub → link: ready'
    && ahead.source === 'source: Oat milk, transaction 2' && ahead.item === '☐ Milk'
    && after.store === 'store: item#i1 at transaction 2' && after.draws === 'draws: 3'
    && after.link === 'link: 4 received' && after.last === 'hub → link: tx' && after.flashing > 0;
  return { ok, first, read, ahead, after };
}
