// Reconnection resumes everything. Ann loses her connection while an action of hers is still
// running. On the next connection her link resumes each doc with the version it holds, and
// sends the action again under the same req, so it runs once.
import { Doc } from '../../../gad/doc.mjs';
import { backoff } from '../../../gad/link.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div class="row"><button id="tick">ann ticks Milk</button><button id="cut">Cut ann's connection</button>
      <button id="rename">The source renames Bread</button><button id="back">The network is back</button>
      <button id="finish">The source finishes the tick</button></div>
    <ul id="rows"></ul>
    <p class="muted">link: <output id="net"></output> · runs at the source: <output id="runs">0</output> ·
      sent again: <output id="resent">0</output> · answers: <output id="answers">0</output></p>`;
  const $ = (selector) => stage.querySelector(selector);

  // `tick` is slow on purpose: it runs at the source until the last button lets it finish.
  let runs = 0;
  const go = Promise.withResolvers();
  const world = make_world({ kinds: [Item], docs: [
    { kind: 'item', key: 'i1', data: { name: 'Milk', done: false } },
    { kind: 'item', key: 'i2', data: { name: 'Bread', done: false } },
  ], actions: { item: { async tick(_, tx) { $('#runs').textContent = ++runs; await go.promise; tx.set(this, { done: true }); } } } });
  $('#finish').onclick = () => go.resolve();

  // `wait` is the link's reconnect policy. This one holds the reconnect while the network is "down".
  let down = false;
  const retry = backoff({ retry_ms: 50 });
  const ann = world.tab('ann', { start: false, wait: (ask) => (down ? null : retry(ask)) });
  // Log what ann's link sends: each sub with the version it holds, each action with its req.
  const open = ann.link.transport;
  ann.link.transport = (io) => {
    const conn = open(io);
    return { ...conn, send(msg) {
      if (msg.type === 'sub') log(`→ sub ${msg.kind}/${msg.key}`, msg.version ? `at version ${msg.version.ver_base} ${msg.version.ver_g}` : '(first read)');
      if (msg.type === 'method') log(`→ method ${msg.name} ${msg.kind}/${msg.key} req ${msg.req}`);
      conn.send(msg);
    } };
  };
  ann.link.start();

  const view = track($('#rows'), (ul) => {
    $('#net').textContent = ann.store.net.link;
    const items = ['i1', 'i2'].map((key) => ann.store.doc('item', key));
    need(...items.map((item) => item.data));
    ul.replaceChildren(...items.map((item) => Object.assign(document.createElement('li'), { textContent: `${item.data.done ? '☑' : '☐'} ${item.data.name}` })));
  });

  let answers = 0;
  $('#tick').onclick = () => ann.store.doc('item', 'i1').action('tick', {}, { queue: true }).then(() => { $('#answers').textContent = ++answers; });
  $('#cut').onclick = () => { down = true; ann.drop(); };
  $('#rename').onclick = () => world.source.commit([{ kind: 'item', key: 'i2', patch: { name: 'Rye bread' } }]);
  $('#back').onclick = () => { down = false; ann.link.wake(); $('#resent').textContent = ann.link.resent.length; };

  return () => { go.resolve(); view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until, sleep, lines }) {
  const see = () => `${texts('#rows li').join(', ')} / link ${text('#net')} / runs ${text('#runs')} / resent ${text('#resent')} / answers ${text('#answers')}`;
  const steps = [];
  const step = async (want, hold = 0) => { await until(() => see() === want, `${want} (saw ${see()})`); if (hold) await sleep(hold); steps.push(see()); return see() === want; };
  let ok = await step('☐ Milk, ☐ Bread / link up / runs 0 / resent 0 / answers 0');
  click('#tick');
  ok = await step('☐ Milk, ☐ Bread / link up / runs 1 / resent 0 / answers 0') && ok;
  click('#cut');
  ok = await step('☐ Milk, ☐ Bread / link down / runs 1 / resent 0 / answers 0') && ok;
  click('#rename');
  ok = await step('☐ Milk, ☐ Bread / link down / runs 1 / resent 0 / answers 0', 150) && ok;   // nothing reaches ann
  const sent = lines().length;
  click('#back');
  ok = await step('☐ Milk, ☐ Rye bread / link up / runs 1 / resent 1 / answers 0', 150) && ok;
  const wire = lines().slice(sent);
  click('#finish');
  ok = await step('☑ Milk, ☐ Rye bread / link up / runs 1 / resent 1 / answers 1', 150) && ok;
  const want = ['→ sub item/i1 at version A 1', '→ sub item/i2 at version A 1', '→ method tick item/i1 req ann.1'];
  return { ok: ok && wire.join('\n') === want.join('\n'), steps, wire, log: lines() };
}
