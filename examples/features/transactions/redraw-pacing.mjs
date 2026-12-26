// One redraw per burst, and paced redraws. track() draws on one shared flush, so a hundred
// changes made in one go cost each host one draw. A host can also ask for at most one draw per
// so many milliseconds, or one per display frame.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { track } from '../../../gad/track.mjs';

class Meter extends Doc { static kind = 'meter'; }
const HOSTS = [['plain', 'no pace', 0], ['slow', 'pace: 500', 500], ['frame', "pace: 'frame'", 'frame']];

export default function demo(stage) {
  stage.innerHTML = `
    <table><tr><th>host</th><th>shows</th><th>draws</th></tr>${HOSTS.map(([name, label]) => `
      <tr class="${name}"><td><code>${label}</code></td><td class="n"></td><td class="draws"></td></tr>`).join('')}</table>
    <div class="row"><button class="burst">100 changes in one go</button><button class="stream">A change every 10 ms for a second</button></div>`;
  const store = new Store().register(Meter);
  const meter = store.local('meter', 'm', { n: 0 });   // a doc that lives in the page
  const bump = () => store.apply(meter, { patch: { n: meter.data.n + 1 } });

  // Three hosts draw the same doc; only the pace differs.
  const views = HOSTS.map(([name, , pace]) => {
    const row = stage.querySelector(`.${name}`);
    let draws = 0;
    return track(row.querySelector('.n'), (host) => {
      host.textContent = meter.data.n;
      row.querySelector('.draws').textContent = ++draws;
    }, { pace });
  });

  stage.querySelector('.burst').onclick = () => { for (let i = 0; i < 100; i += 1) bump(); };
  let timer = null;
  stage.querySelector('.stream').onclick = () => {
    let left = 100;
    clearInterval(timer);
    timer = setInterval(() => { bump(); if (--left === 0) clearInterval(timer); }, 10);
  };

  return () => { clearInterval(timer); for (const view of views) view.disconnect(); };
}

export async function check(stage, { click, text, until }) {
  const see = () => Object.fromEntries(HOSTS.map(([name]) => [name, { n: text(`.${name} .n`), draws: Number(text(`.${name} .draws`)) }]));
  const all = (n) => until(() => Object.values(see()).every((row) => row.n === String(n)) && see(), `every host showing ${n}`, 8000);
  const start = await all(0);
  click('.burst');
  const burst = await all(100);
  const t0 = performance.now();
  click('.stream');
  const stream = await all(200);
  const took = performance.now() - t0;   // about a second; longer on a busy machine
  const cost = (name) => stream[name].draws - burst[name].draws;
  const ok = HOSTS.every(([name]) => start[name].draws === 1 && burst[name].draws === 2)
    && cost('plain') >= 50 && cost('slow') >= 1 && cost('slow') <= Math.floor(took / 500) + 2 && cost('frame') >= 1 && cost('frame') <= cost('plain');
  return { ok, start, burst, stream, took };
}
