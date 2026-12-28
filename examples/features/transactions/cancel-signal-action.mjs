// A sent write may already have committed. Only a dry run can still be abandoned.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Counter extends Doc { static kind = 'counter'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value n">…</p>
    <div class="row"><button class="preview">Preview "add 1"</button>
      <button class="start">Send "add 1"</button><button class="abort">Abort the wait</button></div>
    <p class="muted">the caller: <output class="caller">has not asked</output></p>`;
  const world = make_world({
    kinds: [Counter],
    docs: [{ kind: 'counter', key: 'c', data: { n: 0 } }],
    actions: { counter: { add(_, tx) { tx.set(this, { n: this.data.n + 1 }); } } },
  });
  // A link takes a method not acknowledged within a second for a dead connection. This hub is
  // slow on purpose, so the tab is told to wait longer.
  const { store, link } = world.tab('ann', { ack_min_ms: 5000 });
  const counter = () => store.doc('counter', 'c');
  const view = track(stage.querySelector('.n'), (host) => { host.textContent = need(counter().data)[0].n; });

  let abort = null;
  const caller = stage.querySelector('.caller');
  const send = async (params) => {
    world.slow(400);
    abort = new AbortController();
    caller.textContent = 'waiting';
    // The link's own method call, which doc.action() uses underneath, with a signal.
    caller.textContent = await link.method(counter(), 'add', params, { version: counter().version, signal: abort.signal })
      .then(() => 'answered', (error) => `rejected, ${error.class}: ${error.why}`);
  };
  stage.querySelector('.preview').onclick = () => send({ dry_run: true });
  stage.querySelector('.start').onclick = () => send({});
  stage.querySelector('.abort').onclick = () => abort?.abort();

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  await until(() => text('.n') === '0', 'the counter drawn');
  click('.preview');
  await until(() => text('.caller') === 'waiting', 'the caller waiting');
  click('.abort');
  await until(() => text('.caller') !== 'waiting', 'the caller let go');
  const aborted = { caller: text('.caller'), n: text('.n') };
  click('.start');
  click('.abort');
  await until(() => text('.n') === '1' && text('.caller') === 'answered', 'the sent write settled', 8000);
  return { ok: aborted.caller === 'rejected, transient: aborted' && aborted.n === '0', aborted, caller: text('.caller'), n: text('.n') };
}
