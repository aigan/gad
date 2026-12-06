// Classified failures. Four docs are read through one loader that fails in four ways. Each
// failure lands on its doc as {class, why}; only the transient one is read again.
import { Doc, Store } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { request } from '../../../gad/request.mjs';

class Report extends Doc { static kind = 'failing_report'; }

// The loader: any async function. What it throws decides the class.
const attempts = {};
const reports = request(Report, async (key) => {
  attempts[key] = (attempts[key] ?? 0) + 1;
  if (key === 'nope') throw { class: 'not_found', why: 'no such report' };
  if (key === 'secret') throw { class: 'denied', why: 'not yours' };
  if (key === 'flaky' && attempts[key] < 3) throw { class: 'transient', why: 'try later' };
  if (key === 'broken') throw new Error('division by zero');   // no class: counted as internal
  return { text: 'the report' };
}, { wait: () => 100 });   // a transient failure is read again after 0.1 s, twice at most

export default function demo(stage) {
  const KEYS = ['nope', 'secret', 'flaky', 'broken'];
  stage.innerHTML = `<div class="row"><button id="read">Read the four reports</button></div>
    <ul>${KEYS.map((key) => `<li id="${key}"></li>`).join('')}</ul>`;
  for (const key of KEYS) attempts[key] = 0;
  const store = new Store().register(Report);

  const views = KEYS.map((key) => {
    const host = stage.querySelector(`#${key}`);
    return track(host, () => {
      const report = store.doc('failing_report', key);
      const error = report.error;
      host.textContent = `${key}: ${report.state}${error ? ` · ${error.class}: ${error.why}` : ''}${report.data ? ` · ${report.data.text}` : ''}`
        + (report.state === 'initiating' ? '' : ` · read ${attempts[key]} time${attempts[key] === 1 ? '' : 's'}`);
    });
  });
  stage.querySelector('#read').onclick = () => { for (const key of KEYS) reports.read(store.doc('failing_report', key)); };

  // A read still waiting to be tried again is dropped, so a Reset starts the counts from 0.
  return () => { for (const view of views) view.disconnect(); for (const key of KEYS) reports.cancel(store.doc('failing_report', key)); };
}

export async function check(stage, { click, texts, until }) {
  const first = texts('li');
  click('#read');
  const want = [
    'nope: missing · not_found: no such report · read 1 time',
    'secret: unavailable · denied: not yours · read 1 time',
    'flaky: normal · the report · read 3 times',
    'broken: unavailable · internal: division by zero · read 1 time',
  ];
  await until(() => texts('li').join('|') === want.join('|'), `the four outcomes (it shows ${texts('li').join(' | ')})`);
  return { ok: first.join('|') === 'nope: initiating|secret: initiating|flaky: initiating|broken: initiating', first, rows: texts('li') };
}
