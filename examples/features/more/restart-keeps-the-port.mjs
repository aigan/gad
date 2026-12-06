// A hub replaced while a tab is connected. The old hub says `offline`; the tab's link opens a
// connection to the new hub at once and resumes there, so the page never sees the link go down.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="upgrade">Replace the hub</button><button id="rename">The source renames Milk</button></div>
    <p class="value" id="item"></p>
    <p class="muted">link states the page saw: <output id="states"></output></p>
    <p class="muted">hub that takes connections: <output id="hub"></output> · connections ann opened: <output id="opened"></output> ·
      old hubs stopped: <output id="stopped">0</output></p>`;
  const $ = (selector) => stage.querySelector(selector);
  const world = make_world({ kinds: [Item], docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk' } }] });
  const ann = world.tab('ann');

  const item_view = track($('#item'), (p) => { const [data] = need(ann.store.doc('item', 'i1').data); p.textContent = data.name; });
  // store.net.link is the link's state. This draw writes down every value it takes.
  const states = [];
  const link_view = track($('#states'), (out) => { states.push(ann.store.net.link); out.textContent = states.join(' → '); });

  // world.upgrade() makes a new hub over the same source and stops the old one. In a served
  // application this is the new process taking over; the listening port is that process's.
  let stopped = 0;
  $('#upgrade').onclick = async () => { await world.upgrade(); $('#stopped').textContent = ++stopped; };
  $('#rename').onclick = () => world.source.commit([{ kind: 'item', key: 'i1', patch: { name: 'Oat milk' } }]);

  const show = () => { $('#hub').textContent = world.hub().ver_base; $('#opened').textContent = ann.conns.length; };
  show();
  const timer = setInterval(show, 30);
  return () => { clearInterval(timer); item_view.disconnect(); link_view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep }) {
  const see = () => ({ item: text('#item'), states: text('#states'), hub: text('#hub'), opened: text('#opened'), stopped: text('#stopped') });
  await until(() => text('#item') === 'Milk' && text('#hub') === 'H1' && text('#opened') === '1', 'the item from the first hub');
  const before = see();
  click('#upgrade');
  await until(() => text('#hub') === 'H2' && text('#opened') === '2' && text('#stopped') === '1', 'the old hub stopped and a second connection');
  click('#rename');                                  // only the new hub has a connection to send this on
  await until(() => text('#item') === 'Oat milk', 'a change through the new hub');
  await sleep(100);
  const after = see();
  return { ok: before.states === 'connecting → up' && after.states === 'connecting → up' && after.opened === '2', before, after };
}
