// An abort signal on an action ends the caller's wait, and nothing more. Link.method takes a
// signal; aborting it rejects the caller at once. The method is already on its way, the wire has
// no message that takes it back, and the source runs it.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Counter extends Doc { static kind = 'counter'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value n">…</p>
    <div class="row"><button class="start">Send "add 1" (the hub is 0.4 s away)</button><button class="abort">Abort the wait</button></div>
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
  stage.querySelector('.start').onclick = async () => {
    world.slow(400);
    abort = new AbortController();
    caller.textContent = 'waiting';
    // The link's own method call, which doc.action() uses underneath, with a signal.
    caller.textContent = await link.method(counter(), 'add', {}, { version: counter().version, signal: abort.signal })
      .then(() => 'answered', (error) => `rejected, ${error.class}: ${error.why}`);
  };
  stage.querySelector('.abort').onclick = () => abort?.abort();

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  await until(() => text('.n') === '0', 'the counter drawn');
  click('.start');
  await until(() => text('.caller') === 'waiting', 'the caller waiting');
  click('.abort');
  await until(() => text('.caller') !== 'waiting', 'the caller let go');
  const aborted = { caller: text('.caller'), n: text('.n') };
  await until(() => text('.n') === '1', 'the source ran the action all the same', 8000);
  return { ok: aborted.caller === 'rejected, transient: aborted' && aborted.n === '0', aborted, n: text('.n') };
}
