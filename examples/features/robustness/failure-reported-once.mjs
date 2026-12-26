// One failed draw is one report. The report callback is called once, with the error and the
// handle of the host, when the draw throws. Nothing repeats it later, and a change the host
// never read does not bring it back. A second report means a second draw failed.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { configure, track } from '../../../gad/track.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage, { log }) {
  // configure() is for the whole page: the report becomes an event on the host that failed, so each demo hears only its own.
  configure({ report: (error, handle) => handle.host.dispatchEvent(new CustomEvent('gad-report', { detail: { error, handle } })) });
  stage.innerHTML = `
    <p class="value" id="line"></p>
    <p class="muted">reports: <output id="reports">0</output> · draws: <output id="draws"></output></p>
    <div class="row"><button id="break">Break the draw</button><button id="other">Change a doc the host does not read</button>
      <button id="again">Change the broken doc again</button></div>`;
  const store = new Store().register(Item);
  const item = store.local('item', 'i1', { name: 'Milk', broken: 0 });
  const other = store.local('item', 'i2', { name: 'Bread' });

  const line = stage.querySelector('#line');
  let reports = 0;
  line.addEventListener('gad-report', ({ detail: { error, handle } }) => {
    stage.querySelector('#reports').textContent = ++reports;
    log(`report ${reports}: ${handle.name}: ${error.message}`);
  });
  let draws = 0;
  const view = track(line, () => {
    stage.querySelector('#draws').textContent = ++draws;
    if (item.data.broken) throw new Error(`the item is broken (${item.data.broken})`);
    line.textContent = item.data.name;
  }, { name: 'item-line' });

  const broken = () => store.apply(item, { patch: { broken: item.data.broken + 1 } });
  stage.querySelector('#break').onclick = broken;
  stage.querySelector('#again').onclick = broken;
  stage.querySelector('#other').onclick = () => store.apply(other, { patch: { name: `${other.data.name}!` } });
  return () => view.disconnect();
}

export async function check(stage, { click, text, until, sleep, lines }) {
  const now = () => `reports ${text('#reports')}, draws ${text('#draws')}`;
  const saw = { first: now() };
  click('#break');
  await until(() => text('#reports') === '1', 'the report');
  click('#other');
  await sleep(400);                                    // nothing is owed: a wait shows no late second report
  saw.broken = now();
  click('#again');
  await until(() => text('#reports') === '2', 'the second failed draw reported');
  await sleep(100);
  saw.again = now();
  const log = lines().join(' | ');
  const ok = saw.first === 'reports 0, draws 1' && saw.broken === 'reports 1, draws 2' && saw.again === 'reports 2, draws 3'
    && log === 'report 1: item-line: the item is broken (1) | report 2: item-line: the item is broken (2)';
  return { ok, ...saw, log };
}
