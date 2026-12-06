// Two ways not to wait for ever. A read has a deadline: this load never answers, so each
// attempt fails as `transient` after one second (30 by default), is tried once more, and then
// the error lands on the doc. And settled() resolves once every queued draw has run.
import { Doc, Store } from '../../../gad/doc.mjs';
import { track, settled } from '../../../gad/track.mjs';
import { request } from '../../../gad/request.mjs';

class Report extends Doc { static kind = 'robustness-report'; }
class Title extends Doc { static kind = 'robustness-title'; }

let started = () => {};
// One reader per kind, made once. `wait` says how long to wait before the one retry.
const reports = request(Report, () => { started(); return new Promise(() => {}); }, { deadline: 1000, retries: 1, wait: () => 200 });

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="report"></p>
    <p class="muted">attempts: <output id="attempts">0</output> · states drawn: <output id="states"></output></p>
    <div class="row"><button id="read">Read the report</button></div>
    <p class="value" id="title"></p>
    <p class="muted">read from the page before settled(): "<output id="before"></output>" · after: "<output id="after"></output>"</p>
    <div class="row"><button id="retitle">Change the title and await settled()</button></div>`;
  const store = new Store().register(Report, Title);
  started = () => { stage.querySelector('#attempts').textContent = Number(stage.querySelector('#attempts').textContent) + 1; };

  const host = stage.querySelector('#report');
  const states = [];
  const view = track(host, () => {
    const report = store.doc(Report, 'r1');
    if (states.at(-1) !== report.state) states.push(report.state);
    stage.querySelector('#states').textContent = states.join(' → ');
    host.textContent = report.error ? `${report.error.class}: ${report.error.why}` : report.state;
  });
  stage.querySelector('#read').onclick = () => reports.read(store.doc(Report, 'r1'));

  const title = store.local(Title, 'page', { text: 'Monday' });
  const line = stage.querySelector('#title');
  const titled = track(line, () => { line.textContent = title.data.text; });
  stage.querySelector('#retitle').onclick = async () => {
    store.apply(title, { patch: { text: title.data.text === 'Monday' ? 'Tuesday' : 'Monday' } });
    stage.querySelector('#before').textContent = line.textContent;   // the draw is queued, not run
    await settled();
    stage.querySelector('#after').textContent = line.textContent;
  };
  return () => { reports.cancel(store.doc(Report, 'r1')); view.disconnect(); titled.disconnect(); };
}

export async function check(stage, { click, text, until }) {
  const first = text('#report');
  const t0 = performance.now();
  click('#read');
  await until(() => text('#report').startsWith('transient'), 'the read failed at its deadline', 6000);
  const ms = Math.round(performance.now() - t0);
  const saw = { first, report: text('#report'), attempts: text('#attempts'), states: text('#states'), state: stage.querySelector('#report').dataset.gadState, ms };
  click('#retitle');
  await until(() => text('#after') !== '', 'settled() resolved');
  saw.title = `${text('#before')} then ${text('#after')}`;
  const ok = first === 'initiating' && saw.report === 'transient: no answer in 1 s' && saw.attempts === '2'
    && saw.states === 'initiating → loading → unavailable' && saw.state === 'error' && ms >= 2100 && ms < 4000 && saw.title === 'Monday then Tuesday';
  return { ok, ...saw };
}
