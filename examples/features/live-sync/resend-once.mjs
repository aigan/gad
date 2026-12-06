// An action runs at most once. The connection is cut while the action is still running at the
// source. The link sends the method again on the next connection under the same request key
// (`req`), and the source, which has that key on record, answers with the run in progress.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { tap, line } from './wire.mjs';

class Counter extends Doc { static kind = 'counter'; }

export default function demo(stage, { log, sleep }) {
  stage.innerHTML = `
    <div class="row"><button id="bump">Bump, and cut the connection mid-action</button></div>
    <p class="value" id="n"></p>
    <p class="muted">the source ran <code>bump</code> <output id="runs">0</output> times · the link sent it <output id="sent">0</output> times</p>`;
  // The action takes 300 ms, so there is time to lose the connection while it runs.
  let runs = 0;
  const actions = { counter: {
    async bump(_, tx) {
      stage.querySelector('#runs').textContent = ++runs;
      await sleep(300);
      tx.set(this, { n: this.data.n + 1 });
    },
  } };
  const world = make_world({ kinds: [Counter], actions, docs: [{ kind: 'counter', key: 'c', data: { n: 0 } }] });
  let sent = 0;
  const ann = tap(world.tab('ann', { start: false }), (dir, msg) => {
    if (msg.type === 'method') stage.querySelector('#sent').textContent = ++sent;
    log(line(dir, msg));
  });

  const host = stage.querySelector('#n');
  const view = track(host, () => { host.textContent = `n = ${need(ann.store.doc('counter', 'c').data)[0].n}`; });

  stage.querySelector('#bump').onclick = () => {
    ann.store.doc('counter', 'c').action('bump', {}, { queue: true });
    setTimeout(() => ann.drop(), 100);        // a lost socket; the link reconnects by itself
  };
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep, lines }) {
  await until(() => text('#n') === 'n = 0', 'the counter drawn');
  click('#bump');
  await until(() => text('#n') === 'n = 1' && text('#sent') === '2', 'the bump shown after the resend');
  await sleep(500);
  // The wire in order: welcome, the method, (the cut), the second welcome, the same method again.
  const wire = lines().filter((l) => l.startsWith('→ method') || l === '← welcome');
  const method = '→ method counter/c bump (req ann.1)';
  const saw = { n: text('#n'), runs: text('#runs'), sent: text('#sent'), wire };
  return { ok: saw.n === 'n = 1' && saw.runs === '1' && saw.sent === '2' && wire.join('\n') === ['← welcome', method, '← welcome', method].join('\n'), ...saw };
}
