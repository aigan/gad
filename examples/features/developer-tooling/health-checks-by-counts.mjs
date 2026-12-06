// A leak check by counts. A list that reads three gauges is mounted and unmounted. After
// every unmount nothing may still be observed, and every prepared value that was started
// must have been torn down. settled() says when the releases have run.
import { Doc } from '../../../gad/doc.mjs';
import { track, settled } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Gauge extends Doc {
  static kind = 'leakgauge';   // a name of this demo's own: these counters are kept by kind name, for the whole page
  static prepared = { bar() { return this.data && '#'.repeat(this.data.level); } };
}
const KEYS = ['g1', 'g2', 'g3'];

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="mount">Mount the list</button><button id="unmount">Unmount it</button><button id="ten">Mount and unmount 10 times</button></div>
    <ul id="list"></ul>
    <p class="muted">mounts: <output id="mounts">0</output>, draws by all of them: <output id="draws">0</output></p>
    <p>observed docs: <output id="observed"></output>, prepared values started: <output id="starts"></output>, torn down: <output id="teardowns"></output></p>`;
  const world = make_world({ kinds: [Gauge], docs: KEYS.map((key, i) => ({ kind: 'leakgauge', key, data: { level: i + 1 } })) });
  const { store } = world.tab('ann');
  const list = stage.querySelector('#list');
  let view = null;
  let open = true;            // false once the demo is undone: nothing mounts after that
  let mounts = 0;
  let draws = 0;

  const mount = () => {
    if (view || !open) return;
    stage.querySelector('#mounts').textContent = ++mounts;
    view = track(list, () => {
      list.replaceChildren(...KEYS.map((key) => Object.assign(document.createElement('li'), { textContent: store.doc('leakgauge', key).bar ?? '…' })));
      stage.querySelector('#draws').textContent = ++draws;
    });
  };
  const unmount = () => { view?.disconnect(); view = null; list.replaceChildren(); };
  // The counts a test asserts: what is observed now, and starts against teardowns.
  const show = async () => {
    await settled();
    const stats = store.stats();
    const bar = stats.prepared['leakgauge.bar'] ?? { starts: 0, teardowns: 0 };
    for (const [id, n] of [['observed', stats.observed], ['starts', bar.starts], ['teardowns', bar.teardowns]]) stage.querySelector(`#${id}`).textContent = n;
  };
  stage.querySelector('#mount').onclick = () => { mount(); show(); };
  stage.querySelector('#unmount').onclick = () => { unmount(); show(); };
  stage.querySelector('#ten').onclick = async () => {
    for (let i = 0; i < 10; i++) { mount(); await settled(); unmount(); await settled(); }
    show();
  };
  show();
  return () => { open = false; unmount(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const counts = () => ({ observed: text('#observed'), starts: Number(text('#starts')), teardowns: Number(text('#teardowns')) });
  await until(() => text('#observed') === '0', 'the first count');
  const before = counts();
  click('#mount');
  await until(() => texts('#list li').join() === '#,##,###', 'the gauges drawn');
  await until(() => text('#observed') === '3', 'three observed docs');
  const mounted = counts();
  click('#unmount');
  await until(() => text('#observed') === '0' && counts().teardowns === before.teardowns + 3, 'everything released');
  const unmounted = counts();
  click('#ten');
  await until(() => text('#mounts') === '11' && counts().teardowns === before.teardowns + 33, 'ten rounds released');
  const after = counts();
  const ok = before.starts === before.teardowns && mounted.observed === '3' && mounted.starts - mounted.teardowns === 3
    && unmounted.observed === '0' && unmounted.starts === unmounted.teardowns
    && after.observed === '0' && after.starts === after.teardowns && after.starts === unmounted.starts + 30;
  return { ok, before, mounted, unmounted, after };
}
