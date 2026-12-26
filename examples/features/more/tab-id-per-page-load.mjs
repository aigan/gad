// A tab id per page load. A Link given no `tab` makes a random id and keeps it in memory. The id
// goes into the `req` of each action it sends, which is how the hub knows a repeat of an action.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { Link } from '../../../gad/link.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { in_memory } from '../../lib/in-memory.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="tick">Tick Milk</button><button id="reload">Load the page again</button></div>
    <p class="value" id="item"></p>
    <p class="muted">this page load's tab id: <output id="tab"></output></p>
    <p class="muted">req of the last action sent: <output id="req">none yet</output></p>
    <p class="muted">page loads: <output id="loads">0</output> · different tab ids: <output id="ids">0</output></p>`;
  const $ = (selector) => stage.querySelector(selector);
  const world = make_world({ kinds: [Item], docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk', done: false } }] });
  const ids = new Set();
  let loads = 0;
  let page = null;

  // What a page load does: a new store and a new link. make_world's tabs are named for the
  // demos' sake; this link is made as a page makes it, with no `tab`.
  function load() {
    const store = new Store().register(Item);
    const { transport } = in_memory(world.hub, { actor: 'user:ann' });
    // Show the req of each action on its way out. Nothing is changed.
    const shown = (io) => { const conn = transport(io); return { ...conn, send(msg) { if (msg.type === 'method') $('#req').textContent = msg.req; conn.send(msg); } }; };
    const link = new Link({ store, transport: shown });
    link.start();
    const item = () => store.doc('item', 'i1');
    const view = track($('#item'), (p) => { const [data] = need(item().data); p.textContent = `${data.done ? '☑' : '☐'} ${data.name}`; });
    $('#tick').onclick = () => item().action('set', { done: !item().data.done }, { queue: true });
    $('#tab').textContent = link.tab;
    $('#loads').textContent = ++loads;
    $('#ids').textContent = ids.add(link.tab).size;
    return () => { view.disconnect(); link.stop(); };
  }
  page = load();
  $('#reload').onclick = () => { page(); $('#item').textContent = '…'; $('#req').textContent = 'none yet'; page = load(); };

  return () => page();
}

export async function check(stage, { click, text, until }) {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  await until(() => text('#item') === '☐ Milk', 'the item drawn');
  const first = text('#tab');
  click('#tick');
  await until(() => text('#item') === '☑ Milk', 'the tick');
  const req1 = text('#req');
  click('#tick');
  await until(() => text('#item') === '☐ Milk', 'the second tick');
  const req2 = text('#req');
  click('#reload');
  await until(() => text('#item') === '☐ Milk' && text('#tab') !== first, 'the second page load');
  const second = text('#tab');
  click('#tick');
  await until(() => text('#item') === '☑ Milk', 'the tick after the reload');
  const req3 = text('#req');
  const ok = uuid.test(first) && uuid.test(second) && first !== second && req1 === `${first}.1` && req2 === `${first}.2` && req3 === `${second}.1`
    && text('#loads') === '2' && text('#ids') === '2';
  return { ok, first, second, req1, req2, req3 };
}
