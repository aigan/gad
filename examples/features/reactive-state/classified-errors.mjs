// Classified failures. A page draws four docs whose source fails to load them in four ways.
// Each failure lands on its doc as {class, why}; only the transient one is tried again.
import { Doc } from '../../../gad/doc.mjs';
import { Refusal } from '../../../gad/hub.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Report extends Doc { static kind = 'failing_report'; }
const KEYS = ['nope', 'secret', 'flaky', 'broken'];

export default function demo(stage) {
  stage.innerHTML = `<div class="row"><button id="show">Show the four reports</button></div>
    <ul>${KEYS.map((key) => `<li id="${key}">${key}: not shown</li>`).join('')}</ul>`;
  const loads = Object.fromEntries(KEYS.map((key) => [key, 0]));

  // The source gets a report when it is subscribed. What it throws decides the class.
  const world = make_world({ kinds: [Report], source: { kinds: ['failing_report'], async load({ key }) {
    loads[key]++;
    if (key === 'nope') throw new Refusal('not_found', 'no such report');
    if (key === 'secret') throw new Refusal('denied', 'not yours');
    if (key === 'flaky' && loads[key] < 3) throw new Refusal('transient', 'try later');
    if (key === 'broken') throw new Error('division by zero');   // no class: counted as internal
    world.source.commit([{ kind: 'failing_report', key, data: { text: 'the report' } }]);
  } } });
  const { store } = world.tab('ann');

  let views = [];
  stage.querySelector('#show').onclick = () => {
    if (views.length) return;
    views = KEYS.map((key) => track(stage.querySelector(`#${key}`), (host) => {
      const report = store.doc('failing_report', key);
      const error = report.error;
      host.textContent = `${key}: ${report.state}${error ? ` · ${error.class}: ${error.why}` : ''}${report.data ? ` · ${report.data.text}` : ''}`
        + ` · loaded ${loads[key]} time${loads[key] === 1 ? '' : 's'}`;
    }));
  };
  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, texts, until }) {
  click('#show');
  const want = [
    'nope: missing · not_found: no such report · loaded 1 time',
    'secret: unavailable · denied: not yours · loaded 1 time',
    'flaky: normal · the report · loaded 3 times',
    'broken: unavailable · internal: division by zero · loaded 1 time',
  ];
  await until(() => texts('li').join('|') === want.join('|'), `the four outcomes (it shows ${texts('li').join(' | ')})`);
  return { ok: true, rows: texts('li') };
}
