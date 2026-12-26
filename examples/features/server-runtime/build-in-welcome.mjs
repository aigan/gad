// The build travels in the hub's welcome. This page's link says it runs v1; when a hub of another
// build welcomes it, the link calls on_reload once. A real page would reload there; this one
// shows a notice, and keeps working. +1 is off while the counter is unconfirmed: from the old hub's
// close until the new hub answers its resume, `can_act` refuses it.
import { Doc, can_act } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { Hub, Source } from '../../../gad/hub.mjs';
import { Link } from '../../../gad/link.mjs';
import { track } from '../../../gad/track.mjs';
import { in_memory } from '../../lib/in-memory.mjs';

class Counter extends Doc { static kind = 'counter'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p class="muted">page build: v1 · hub build: <output id="hub">v1</output> · on_reload calls: <output id="calls">0</output></p>
    <p id="notice" class="flux"></p>
    <p class="value" id="count"></p>
    <div class="row"><button id="add">+1</button><button id="deploy">Deploy the next build</button></div>`;
  const source = new Source({ owner: 'demo', ver_base: 'A', ver_g: 1, authorize: { counter: () => true },
    docs: [{ kind: 'counter', key: 'c', data: { n: 0 } }] });
  let version = 1;
  const new_hub = () => new Hub({ ver_base: `H${version}`, build: `v${version}`, sources: [source], auto: true });
  let hub = new_hub();

  const store = new Store().register(Counter);
  let calls = 0;
  const link = new Link({ store, transport: in_memory(() => hub, { actor: 'user:ann' }).transport, tab: 'ann',
    build: 'v1',
    on_reload(build) {
      stage.querySelector('#calls').textContent = ++calls;
      stage.querySelector('#notice').textContent = `The hub now serves ${build}. Reload to get it.`;
    } }).start();

  const host = stage.querySelector('#count');
  const add = stage.querySelector('#add');
  const view = track(host, () => {
    const doc = store.doc('counter', 'c');
    host.textContent = doc.data?.n ?? '…';
    add.disabled = can_act(doc) !== '';
  });
  add.onclick = () => {
    const doc = store.doc('counter', 'c');
    doc.action('set', { n: doc.data.n + 1 }, { queue: true });
  };

  // A deploy: a hub of the next build takes new connections, the old one says offline and drains.
  stage.querySelector('#deploy').onclick = () => {
    const old = hub;
    version += 1;
    hub = new_hub();
    stage.querySelector('#hub').textContent = `v${version}`;
    old.stop({ timeout: 2000 });
  };
  return () => { view.disconnect(); link.stop(); };
}

export async function check(stage, { click, text, until }) {
  await until(() => text('#count') === '0', 'the counter');
  click('#add');
  await until(() => text('#count') === '1', 'the first +1');
  const before = { calls: text('#calls'), notice: text('#notice') };
  click('#deploy');
  await until(() => text('#calls') === '1', 'on_reload called');
  const told = text('#notice');
  await until(() => !stage.querySelector('#add').disabled, '+1 enabled once the new hub confirms the counter');
  click('#add');
  await until(() => text('#count') === '2', '+1 on the new hub');
  click('#deploy');
  click('#add'); // still enabled, the second hub's offline not yet here: it refuses this, and the third hub answers it
  await until(() => text('#count') === '3', '+1 on the third hub');
  const after = { calls: text('#calls'), hub: text('#hub'), notice: text('#notice') };
  return { ok: before.calls === '0' && before.notice === '' && told === 'The hub now serves v2. Reload to get it.'
    && after.calls === '1' && after.hub === 'v3' && after.notice === told, before, told, after };
}
