// A stop that reaches its deadline. Ann's slow action never finishes, so after half a second the
// hub closes her connection anyway and its report names what was still open.
import { Hub, Source } from '../../../gad/hub.mjs';

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div class="row"><button id="start">Ann: start an action that hangs</button><button id="stop">Stop the hub (0.5 s)</button></div>
    <p class="muted">stop report: <output id="report">(not stopped)</output></p>
    <p class="muted">stop took <output id="took">…</output> ms</p>`;

  let finish; // only the demo's Reset lets the action go
  const gate = new Promise((resolve) => { finish = resolve; });
  const source = new Source({ owner: 'demo', ver_base: 'A', ver_g: 1, authorize: { job: () => true },
    docs: [{ kind: 'job', key: 'j1', data: {} }],
    actions: { job: { async hang() { await gate; } } } });
  const hub = new Hub({ ver_base: 'H1', sources: [source], auto: true });

  let live = true; // false after Reset: this run's hub may still be closing connections
  const connect = (name) => hub.connect({ actor: `user:${name}`, send() {},
    on_close: (code, why) => live && log(`hub closes ${name}'s connection (${code}${why && `, ${why}`})`) });
  const ann = connect('ann');
  connect('bo'); // idle: closed at once, and not in the report

  let id = 0;
  stage.querySelector('#start').onclick = () => {
    id += 1;
    ann.receive({ type: 'method', id, req: `ann.${id}`, name: 'hang', kind: 'job', key: 'j1', params: {}, version: null });
    log(`ann sent request ${id}`);
  };
  stage.querySelector('#stop').onclick = async () => {
    const t0 = performance.now();
    const report = await hub.stop({ timeout: 500 });
    if (!live) return;
    // The report is data: one entry per connection the deadline closed, with its open request ids.
    stage.querySelector('#report').textContent = JSON.stringify(report);
    stage.querySelector('#took').textContent = Math.round((performance.now() - t0) / 100) * 100;
  };
  return () => { live = false; finish(); hub.stop({ timeout: 0 }); };
}

export async function check(stage, { click, text, until, lines }) {
  click('#start');
  click('#start');
  click('#stop');
  await until(() => lines().includes("hub closes bo's connection (1001)"), 'bo closed at once');
  const early = text('#report');
  await until(() => text('#report') !== '(not stopped)', 'the report');
  const saw = { report: text('#report'), took: text('#took'), last: lines().at(-1) };
  return { ok: early === '(not stopped)' && saw.report === '{"forced":[{"actor":"user:ann","jobs":[1,2]}]}'
    && ['500', '600'].includes(saw.took) && saw.last === "hub closes ann's connection (1001, stop deadline)", early, ...saw };
}
