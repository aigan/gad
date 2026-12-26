// Paced redraws. One counter changes 100 times in about half a second. Three hosts draw it: one
// on every change, one at most every 250 ms, one at most once per display frame.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { track } from '../../../gad/track.mjs';

class Progress extends Doc { static kind = 'progress'; }

export default function demo(stage) {
  const row = (id, label) => `<p>${label}: <strong id="${id}"></strong> <span class="muted">draws: <output id="${id}-draws">0</output></span></p>`;
  stage.innerHTML = `${row('each', 'no pace')}${row('ms', 'pace: 250')}${row('frame', "pace: 'frame'")}
    <div class="row"><button id="burst">Change it 100 times</button></div>`;
  const store = new Store().register(Progress);
  const progress = store.local('progress', 'p', { n: 0 });

  const counted = (id, options) => {
    const host = stage.querySelector(`#${id}`);
    let draws = 0;
    return track(host, () => {
      host.textContent = progress.data.n;
      stage.querySelector(`#${id}-draws`).textContent = ++draws;
    }, options);
  };
  const views = [counted('each'), counted('ms', { pace: 250 }), counted('frame', { pace: 'frame' })];

  // One change every 5 ms, each in a task of its own, as progress from a server would arrive.
  let timer = null;
  stage.querySelector('#burst').onclick = () => {
    if (timer !== null) return;
    const end = progress.data.n + 100;
    timer = setInterval(() => {
      store.apply(progress, { data: { n: progress.data.n + 1 } });
      if (progress.data.n === end) { clearInterval(timer); timer = null; }
    }, 5);
  };

  return () => { clearInterval(timer); for (const view of views) view.disconnect(); };
}

export async function check(stage, { click, text, until }) {
  const draws = (id) => Number(text(`#${id}-draws`));
  click('#burst');
  // Every host ends on the last value, however few draws it made.
  await until(() => ['each', 'ms', 'frame'].every((id) => text(`#${id}`) === '100'), 'all three at 100', 8000);
  const saw = { each: draws('each'), ms: draws('ms'), frame: draws('frame') };
  return { ok: saw.each === 101 && saw.ms >= 2 && saw.ms <= 25 && saw.frame >= 2 && saw.frame < saw.each, ...saw };
}
