// Hub.stop from the hub's side. Two connections are opened by hand, with no link, so the log
// shows exactly what the hub sends each one and when it closes it.
import { Hub, Source } from '../../../gad/hub.mjs';

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div class="row"><button id="start">Ann: start a slow action</button><button id="stop">Stop the hub (5 s)</button></div>
    <div class="row"><button id="late">Ann: send a late action</button><button id="new">A new tab connects</button>
      <button id="finish">The slow action finishes</button></div>
    <p class="muted">stop report: <output id="report">(not stopped)</output></p>`;

  // `slow` waits for the Finish button, as an action that waits for a database would.
  let finish;
  const gate = new Promise((resolve) => { finish = resolve; });
  const source = new Source({ owner: 'demo', ver_base: 'A', ver_g: 1, authorize: { job: () => true },
    docs: [{ kind: 'job', key: 'j1', data: { done: false } }],
    actions: { job: { async slow(_, tx) { await gate; tx.set(this, { done: true }); } } } });
  const hub = new Hub({ ver_base: 'H1', sources: [source], auto: true });

  // After Reset this run writes nothing more: its hub may still be closing connections.
  let live = true;
  const say = (line) => { if (live) log(line); };
  const connect = (name) => hub.connect({ actor: `user:${name}`,
    send(msg) {
      if (msg.type === 'welcome') return;
      say(`hub → ${name}: ${[msg.type, msg.id, msg.error && `refused, ${msg.error.class}: ${msg.error.why}`].filter(Boolean).join(' ')}`);
    },
    on_close: (code) => say(`hub closes ${name}'s connection (${code})`) });
  const ann = connect('ann');
  connect('bo'); // bo has nothing open: an idle tab
  const method = (id, name) => ann.receive({ type: 'method', id, req: `ann.${id}`, name, kind: 'job', key: 'j1', params: {}, version: null });

  stage.querySelector('#start').onclick = () => method(1, 'slow');
  stage.querySelector('#stop').onclick = async () => {
    const report = await hub.stop({ timeout: 5000 }); // resolves once no connection is left
    if (live) stage.querySelector('#report').textContent = JSON.stringify(report);
  };
  stage.querySelector('#late').onclick = () => method(2, 'set');
  stage.querySelector('#new').onclick = () => {
    try { connect('cy'); log('cy connected'); } catch (error) { log(`cy is refused: ${error.message}`); }
  };
  stage.querySelector('#finish').onclick = () => finish();
  return () => { live = false; finish(); hub.stop({ timeout: 0 }); };
}

export async function check(stage, { click, text, until, lines }) {
  click('#start');
  await until(() => lines().includes('hub → ann: ack 1'), 'the slow action received');
  click('#stop');
  await until(() => lines().includes("hub closes bo's connection (1001)"), 'bo closed');
  click('#late');
  await until(() => lines().includes('hub → ann: result 2 refused, transient: offline'), 'the late action refused');
  click('#new');
  await until(() => lines().includes('cy is refused: the hub is stopping'), 'cy refused');
  const waiting = { report: text('#report'), ann_open: !lines().includes("hub closes ann's connection (1001)"),
    offline: lines().filter((line) => /^hub → (ann|bo): offline$/.test(line)).length };
  click('#finish');
  await until(() => text('#report') !== '(not stopped)', 'the stop report');
  const end = lines().slice(-2);
  return { ok: waiting.report === '(not stopped)' && waiting.ann_open && waiting.offline === 2
    && end.join() === "hub → ann: result 1,hub closes ann's connection (1001)" && text('#report') === '{"forced":[]}', waiting, end, report: text('#report') };
}
