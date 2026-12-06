// Cancel a pending read. request.cancel(doc) drops the pending read: the load's signal is
// aborted, whoever waited is let go, the doc keeps what it had, and the next ask reads again.
import { Doc, Store } from '../../../gad/doc.mjs';
import { request } from '../../../gad/request.mjs';
import { track } from '../../../gad/track.mjs';

class Report extends Doc { static kind = 'tx_report'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div class="row"><button class="load">Load the report (0.6 s)</button><button class="cancel">Cancel</button></div>
    <p class="report value"></p>
    <p class="muted">reading: <output class="reading"></output> · loads started: <output class="loads">0</output></p>`;
  let loads = 0;
  let live = true;   // false once this run is undone: its cancelled read then writes no line
  const reports = request(Report, async (key, { signal }) => {
    const n = ++loads;
    stage.querySelector('.loads').textContent = n;
    signal.addEventListener('abort', () => { if (live) log(`load ${n}: its signal was aborted`); });   // a fetch would stop here
    await new Promise((resolve) => setTimeout(resolve, 600));
    return { text: `report from load ${n}` };
  });

  const store = new Store().register(Report);
  const report = store.doc('tx_report', 'r1');
  const view = track(stage.querySelector('.report'), (host) => {
    host.textContent = report.data?.text ?? 'no report';
    stage.querySelector('.reading').textContent = report.reading ? 'yes' : 'no';
  });

  stage.querySelector('.load').onclick = async () => {
    await reports.read(report);   // settles when the read lands, and also when it is cancelled
    if (live) log(`a caller's wait ended; the doc holds: ${report.data?.text ?? 'nothing'}`);
  };
  stage.querySelector('.cancel').onclick = () => reports.cancel(report);

  return () => { live = false; reports.cancel(report); view.disconnect(); };
}

export async function check(stage, { click, text, until, lines }) {
  const see = () => `${text('.report')} / reading ${text('.reading')} / loads ${text('.loads')}`;
  click('.load');
  await until(() => see() === 'no report / reading yes / loads 1', 'the first load running');
  click('.cancel');
  await until(() => lines().length === 2, 'the abort and the caller let go');
  const cancelled = { see: see(), lines: lines().join(' | ') };
  click('.load');   // not answered yet, so a join reads again
  await until(() => see() === 'report from load 2 / reading no / loads 2', 'the second load landed', 8000);
  const ok = cancelled.see === 'no report / reading no / loads 1'
    && cancelled.lines === 'load 1: its signal was aborted | a caller\'s wait ended; the doc holds: nothing'
    && lines().at(-1) === 'a caller\'s wait ended; the doc holds: report from load 2';
  return { ok, cancelled, lines: lines() };
}
