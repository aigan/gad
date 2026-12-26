// A hub upgrade under a running action. Hub H1 says offline and drains with a deadline; the tab
// moves to H2 at once, and when H1 closes its connection the tab sends the open request again
// under the same request id. The source runs it once. The log is what ann's link sends.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { Hub, Source } from '../../../gad/hub.mjs';
import { Link } from '../../../gad/link.mjs';
import { track } from '../../../gad/track.mjs';
import { in_memory } from '../../lib/in-memory.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <p class="value" id="row"></p>
    <p class="muted">link states seen: <output id="states"></output> · the source ran the action <output id="runs">0</output> times</p>
    <div class="row"><button id="start">Ann: start a slow action</button><button id="upgrade">Upgrade the hub (0.5 s)</button>
      <button id="finish">The slow action finishes</button></div>`;

  let finish, runs = 0, live = true; // live: false after Reset
  const gate = new Promise((resolve) => { finish = resolve; });
  const source = new Source({ owner: 'demo', ver_base: 'A', ver_g: 1, authorize: { todo: () => true },
    docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk', done: false } }],
    actions: { todo: { async slow(_, tx) {
      stage.querySelector('#runs').textContent = ++runs;
      await gate;
      tx.set(this, { done: true });
    } } } });
  let n = 1;
  let hub = new Hub({ ver_base: 'H1', sources: [source], auto: true });

  // The transport, with each request the link sends written to the log beside the hub it goes to.
  const store = new Store().register(Todo);
  const { transport } = in_memory(() => hub, { actor: 'user:ann' });
  const logged = (handlers) => {
    const to = hub.ver_base;
    const t = transport(handlers);
    return { ...t, send(msg) {
      if (msg.type === 'method') log(`ann → ${to}: method ${msg.name}, req ${msg.req}`);
      if (msg.type === 'sub') log(`ann → ${to}: sub ${msg.key}${msg.version ? `, I hold ${msg.version.ver_base}:${msg.version.ver_g}` : ''}`);
      t.send(msg);
    } };
  };
  const link = new Link({ store, transport: logged, tab: 'ann' }).start();

  const row = stage.querySelector('#row');
  const states = stage.querySelector('#states');
  const views = [
    track(row, () => {
      const doc = store.doc('todo', 't1');
      row.textContent = doc.data ? `${doc.data.done ? '☑' : '☐'} ${doc.data.name}` : '…';
    }),
    track(states, () => { states.textContent += `${states.textContent && ', '}${store.net.link}`; }),
  ];

  stage.querySelector('#start').onclick = () => store.doc('todo', 't1').action('slow').catch((error) => live && log(`refused: ${error.why}`));
  stage.querySelector('#upgrade').onclick = async () => {
    const old = hub;
    hub = new Hub({ ver_base: `H${++n}`, sources: [source], auto: true }); // new connections go here
    const report = await old.stop({ timeout: 500 });
    if (live) log(`${old.ver_base} stopped: ${JSON.stringify(report)}`);
  };
  stage.querySelector('#finish').onclick = () => finish();
  return () => { live = false; finish(); views.forEach((view) => view.disconnect()); link.stop(); };
}

export async function check(stage, { click, text, until, lines }) {
  await until(() => text('#row') === '☐ Buy milk', 'the row');
  click('#start');
  await until(() => text('#runs') === '1', 'the action running');
  click('#upgrade');
  await until(() => lines().some((line) => line.startsWith('H1 stopped')), 'H1 stopped');
  await until(() => lines().includes('ann → H2: method slow, req ann.1'), 'the request sent again');
  const during = { row: text('#row'), lines: lines() };
  click('#finish');
  await until(() => text('#row') === '☑ Buy milk', 'the action done');
  const end = { runs: text('#runs'), states: text('#states'), refused: lines().some((line) => line.startsWith('refused')) };
  const want = ['ann → H1: sub t1', 'ann → H1: method slow, req ann.1', 'ann → H2: sub t1, I hold A:1', 'ann → H2: method slow, req ann.1'];
  return { ok: during.row === '☐ Buy milk' && want.every((line) => during.lines.includes(line)) && during.lines.some((line) => line.includes('"jobs":['))
    && end.runs === '1' && end.states === 'connecting, up' && !end.refused, during, end };
}
