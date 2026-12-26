// A lost connection. The link asks its `wait` policy how long to wait before each reconnect;
// the default policy is backoff(). Here it runs with short waits (100 ms doubling to 800 ms) so
// the doubling shows in a few seconds, and the log names each wait as the link asks for it.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { Hub, Source } from '../../../gad/hub.mjs';
import { Link, backoff } from '../../../gad/link.mjs';
import { track } from '../../../gad/track.mjs';
import { in_memory } from '../../lib/in-memory.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <p class="muted">link: <output id="link"></output> · backoff() by default waits <output id="defaults"></output> ms</p>
    <ul><li id="t1"></li><li id="t2">t2: not opened</li></ul>
    <div class="row"><button id="cut">Cut the connection</button><button id="open">Open t2</button>
      <button id="restore">Restore the hub</button></div>`;
  // What the default policy answers for reconnect attempts 1 to 9.
  stage.querySelector('#defaults').textContent = Array.from({ length: 9 }, (_, i) => backoff()({ what: 'reconnect', attempt: i + 1 })).join(', ');

  const source = new Source({ owner: 'demo', ver_base: 'A', ver_g: 1,
    docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk' } }, { kind: 'todo', key: 't2', data: { name: 'Call mom' } }] });
  const real = new Hub({ ver_base: 'H1', sources: [source], auto: true });
  const refusing = { connect() { throw new Error('connection refused'); } };
  let hub = real;

  const store = new Store().register(Todo);
  const { transport, conns } = in_memory(() => hub, { actor: 'user:ann' });
  const policy = backoff({ retry_ms: 100, retry_max_ms: 800 });
  const link = new Link({ store, transport, tab: 'ann', wait(asked) {
    const ms = policy(asked);
    if (asked.what === 'reconnect') log(`reconnect ${asked.attempt}: wait ${ms} ms`);
    return ms;
  } }).start();

  const views = [];
  const follow = (host, draw) => views.push(track(host, () => { host.textContent = draw(); }));
  follow(stage.querySelector('#link'), () => store.net.link);
  const row = (key) => follow(stage.querySelector(`#${key}`), () => {
    const doc = store.doc('todo', key);
    return `${key}: ${doc.data?.name ?? 'no data'} (${doc.state})`;
  });
  row('t1');

  stage.querySelector('#cut').onclick = () => { hub = refusing; conns.at(-1).close(); };
  stage.querySelector('#open').onclick = (event) => { row('t2'); event.target.disabled = true; };
  stage.querySelector('#restore').onclick = () => { hub = real; };
  return () => { views.forEach((view) => view.disconnect()); link.stop(); };
}

export async function check(stage, { click, text, until, lines }) {
  await until(() => text('#t1') === 't1: Buy milk (normal)' && text('#link') === 'up', 't1 drawn');
  const defaults = text('#defaults');
  click('#cut');
  await until(() => text('#link') === 'down', 'the link down');
  click('#open');
  await until(() => text('#t2') === 't2: no data (unavailable)', 't2 unavailable');
  const down = { t1: text('#t1'), t2: text('#t2') };
  await until(() => lines().length >= 6, 'six waits asked for');
  const waits = lines().slice(0, 6);
  click('#restore');
  await until(() => text('#link') === 'up' && text('#t1') === 't1: Buy milk (normal)' && text('#t2') === 't2: Call mom (normal)', 'everything back');
  const want = [0, 100, 200, 400, 800, 800].map((ms, i) => `reconnect ${i + 1}: wait ${ms} ms`);
  return { ok: defaults === '0, 500, 1000, 2000, 4000, 8000, 16000, 30000, 30000' && down.t1 === 't1: Buy milk (updating)'
    && waits.join() === want.join(), defaults, down, waits };
}
