// Catch-up after a disconnect. A tab that reconnects asks for each doc it holds again and says
// which version it has; the hub answers unchanged, the doc again, or gone. The log shows both
// sides of that exchange.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { Hub, Source } from '../../../gad/hub.mjs';
import { Link, on_wake } from '../../../gad/link.mjs';
import { track } from '../../../gad/track.mjs';
import { in_memory } from '../../lib/in-memory.mjs';

class Todo extends Doc { static kind = 'todo'; }
const NAMES = { t1: 'Buy milk', t2: 'Call mom', t3: 'Fix the bug' };

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <ul id="rows"></ul>
    <div class="row"><button id="cut">Cut the connection</button>
      <button id="edit">The source renames t2 and removes t3</button><button id="reconnect">Reconnect</button></div>`;
  const source = new Source({ owner: 'demo', ver_base: 'A', ver_g: 1,
    docs: Object.entries(NAMES).map(([key, name]) => ({ kind: 'todo', key, data: { name } })) });
  const hub = new Hub({ ver_base: 'H1', sources: [source], auto: true });
  const store = new Store().register(Todo);
  const { transport, conns } = in_memory(() => hub, { actor: 'user:ann' });

  // The same transport, with each sub the tab sends and each answer of the hub written to the log.
  const asked = new Map(); // request id → key
  const listening = (handlers) => {
    const t = transport({ ...handlers, on_message(msg) {
      if (msg.type === 'tx') for (const ch of msg.changes) log(`hub: ${ch.key} ${ch.gone ? 'is gone' : `whole, at ${msg.ver_base}:${msg.ver_g}`}`);
      if (msg.type === 'ready' && msg.unchanged) log(`hub: ${asked.get(msg.id)} is unchanged`);
      handlers.on_message(msg);
    } });
    return { ...t, send(msg) {
      if (msg.type === 'sub') {
        asked.set(msg.id, msg.key);
        log(`tab: sub ${msg.key}${msg.version ? `, I hold ${msg.version.ver_base}:${msg.version.ver_g}` : ''}`);
      }
      t.send(msg);
    } };
  };
  // `on_wake`: after a lost connection this link waits for wake() instead of reconnecting by itself.
  const link = new Link({ store, transport: listening, tab: 'ann', wait: on_wake }).start();

  const rows = stage.querySelector('#rows');
  const view = track(rows, () => {
    rows.replaceChildren(...Object.keys(NAMES).map((key) => {
      const doc = store.doc('todo', key);
      const li = document.createElement('li');
      li.id = key;
      // A removed doc has no data; what it last held is in doc_old.
      li.textContent = `${key} ${(doc.data ?? doc.doc_old)?.name ?? '…'} (${doc.state})`;
      return li;
    }));
  });

  stage.querySelector('#cut').onclick = () => conns.at(-1).close();
  stage.querySelector('#edit').onclick = (event) => {
    source.commit([{ kind: 'todo', key: 't2', patch: { name: 'Call dad' } }, { kind: 'todo', key: 't3', gone: true }]);
    event.target.disabled = true;
  };
  stage.querySelector('#reconnect').onclick = () => link.wake();

  return () => { view.disconnect(); link.stop(); };
}

export async function check(stage, { click, text, texts, until, sleep, lines }) {
  await until(() => texts('li').join() === 't1 Buy milk (normal),t2 Call mom (normal),t3 Fix the bug (normal)', 'three rows');
  click('#cut');
  await until(() => texts('li').every((row) => row.endsWith('(updating)')), 'rows drawn from memory');
  click('#edit');
  await sleep(100);
  const down = texts('li');
  const before = lines().length;
  click('#reconnect');
  await until(() => text('#t2') === 't2 Call dad (normal)' && text('#t3') === 't3 Fix the bug (deleted)' && text('#t1') === 't1 Buy milk (normal)', 'the rows caught up');
  const said = lines().slice(before);
  const want = ['tab: sub t1, I hold A:1', 'tab: sub t2, I hold A:1', 'tab: sub t3, I hold A:1', 'hub: t1 is unchanged', 'hub: t2 whole, at A:2', 'hub: t3 is gone'];
  return { ok: down[1] === 't2 Call mom (updating)' && down[2] === 't3 Fix the bug (updating)' && said.length === 6 && want.every((line) => said.includes(line)), down, said };
}
