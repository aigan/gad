// pace: how often a host may redraw. Three hosts draw the same doc while it changes 200 times
// in about a second: one with no pace, one with pace 250 (ms), one with pace 'frame'.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { track } from '../../../gad/track.mjs';

class Meter extends Doc { static kind = 'meter'; }

export default function demo(stage) {
  stage.innerHTML = `
    <table>
      <tr><th>host</th><th>shows</th><th>draws</th></tr>
      <tr id="plain"><td>no pace</td><td class="n"></td><td class="draws"></td></tr>
      <tr id="ms"><td>pace: 250</td><td class="n"></td><td class="draws"></td></tr>
      <tr id="frame"><td>pace: 'frame'</td><td class="n"></td><td class="draws"></td></tr>
    </table>
    <p class="muted">changes: <output id="changes">0</output> · took <output id="took">0</output> ms ·
      display refreshes meanwhile: <output id="frames">0</output></p>
    <div class="row"><button id="burst">Change the doc 200 times</button></div>`;
  const store = new Store().register(Meter);
  const meter = store.local('meter', 'm', { n: 0 });

  // The same draw three times. Only the option differs.
  const host = (id, pace) => {
    const row = stage.querySelector(id);
    let draws = 0;
    return track(row, () => {
      row.querySelector('.n').textContent = meter.data.n;
      row.querySelector('.draws').textContent = ++draws;
    }, { pace });
  };
  const views = [host('#plain'), host('#ms', 250), host('#frame', 'frame')];

  // One change every 5 ms, each in a task of its own, as changes from a hub arrive.
  let timer = null;
  let frames = 0;
  let counting = 0;
  let bursting = false;
  // Counts the display's refreshes during the burst, and the one after it, where a last paced draw lands.
  const count = () => { stage.querySelector('#frames').textContent = ++frames; counting = bursting ? requestAnimationFrame(count) : 0; };
  stage.querySelector('#burst').onclick = () => {
    if (timer !== null) return;
    const t0 = performance.now();
    let left = 200;
    bursting = true;
    if (!counting) counting = requestAnimationFrame(count);
    timer = setInterval(() => {
      store.apply(meter, { patch: { n: meter.data.n + 1 } });
      stage.querySelector('#changes').textContent = meter.data.n;
      stage.querySelector('#took').textContent = Math.round(performance.now() - t0);
      if (--left > 0) return;
      clearInterval(timer);
      timer = null;
      bursting = false;
    }, 5);
  };

  return () => { clearInterval(timer); cancelAnimationFrame(counting); for (const view of views) view.disconnect(); };
}

export async function check(stage, { click, text, texts, until }) {
  const first = texts('.draws').join(' ');
  click('#burst');
  // A paced host draws the last change too, a little later: wait for all three to show it.
  await until(() => texts('.n').join(' ') === '200 200 200', 'every host showing 200', 20000);
  const [plain, ms, frame] = texts('.draws').map(Number);
  const took = Number(text('#took'));
  const frames = Number(text('#frames'));
  // Each count started at 1, the first draw. The rest came during the burst.
  const ok = first === '1 1 1' && plain - 1 === 200                       // one draw per change
    && ms - 1 >= Math.floor(took / 300) && ms - 1 <= took / 250 + 2       // about one per 250 ms, the last change included
    && frame - 1 >= 3 && frame - 1 <= frames;                             // never more than the display refreshed
  return { ok, first, plain, ms, frame, took, frames };
}
