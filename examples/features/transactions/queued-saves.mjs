// A second save waits for the first. Two actions on one doc, sent together, carry the same
// version, and the source refuses the second as stale. With {queue: true} the second is sent
// only when the first has settled, so it carries the version the first produced.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { in_memory } from '../../lib/in-memory.mjs';

class Counter extends Doc { static kind = 'counter'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <p class="value n">…</p>
    <div class="row"><button class="queued">Add 1 twice, queued</button><button class="at-once">Add 1 twice, not queued</button></div>`;
  const world = make_world({
    kinds: [Counter],
    docs: [{ kind: 'counter', key: 'c', data: { n: 0 } }],
    actions: { counter: { add(_, tx) { tx.set(this, { n: this.data.n + 1 }); } } },
  });

  // The tab's transport, 0.3 s each way, with each method and each answer written to the log.
  const { transport } = in_memory(world.hub, { actor: 'user:ann', delay: () => 300 });
  const logged = (handlers) => {
    const wire = transport({ ...handlers, on_message(msg) {
      if (msg.type === 'result') log(`hub: result ${msg.id}, ${msg.error ? `${msg.error.class}: ${msg.error.why}` : `new version ${msg.versions[0].ver_g}`}`);
      handlers.on_message(msg);
    } });
    return { ...wire, send(msg) { if (msg.type === 'method') log(`tab: method ${msg.id}, add at version ${msg.version.ver_g}`); wire.send(msg); } };
  };
  // A link takes a method not acknowledged within a second for a dead connection. This hub is
  // slow on purpose, so the tab is told to wait longer.
  const { store } = world.tab('ann', { transport: logged, ack_min_ms: 5000 });
  const counter = () => store.doc('counter', 'c');

  const view = track(stage.querySelector('.n'), (host) => { host.textContent = need(counter().data)[0].n; });

  const twice = (options) => {
    log(options.queue ? '— queued —' : '— not queued —');
    for (let i = 0; i < 2; i += 1) counter().action('add', {}, options).catch(() => {}); // the log shows the refusal
  };
  stage.querySelector('.queued').onclick = () => twice({ queue: true });
  stage.querySelector('.at-once').onclick = () => twice({});

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep, lines }) {
  await until(() => text('.n') === '0', 'the counter drawn');
  click('.queued');
  await until(() => lines().filter((line) => line.startsWith('hub: result')).length === 2, 'two answers', 8000);
  await until(() => text('.n') === '2', 'both adds drawn');
  const queued = lines().join(' | ');
  click('.at-once');
  await until(() => lines().filter((line) => line.startsWith('hub: result')).length === 4, 'two more answers', 8000);
  await sleep(50);
  const at_once = lines().slice(5).join(' | ');
  const ok = queued === '— queued — | tab: method 2, add at version 1 | hub: result 2, new version 2 | tab: method 3, add at version 2 | hub: result 3, new version 3'
    && at_once === '— not queued — | tab: method 4, add at version 3 | tab: method 5, add at version 3 | hub: result 4, new version 4 | hub: result 5, denied: stale version'
    && text('.n') === '3';
  return { ok, queued, at_once, n: text('.n') };
}
