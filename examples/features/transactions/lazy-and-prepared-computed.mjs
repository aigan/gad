// Lazy and prepared computed values. A computed value is a getter: it caches nothing and runs
// each time it is read. A prepared value runs once per change of what it reads, however many
// hosts read it, and tells its readers only when its result differs.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { track, settled } from '../../../gad/track.mjs';

const runs = { label: 0, summary: 0, unread: 0 };
class Item extends Doc {
  static kind = 'item';
  static computed = {
    label() { runs.label += 1; return `${this.data.done ? '☑' : '☐'} ${this.data.name}`; },
    unread() { runs.unread += 1; return this.data.name.length; },          // no draw reads this one
  };
  static prepared = { summary() { runs.summary += 1; return { initial: this.data.name[0] }; } };
}

export default function demo(stage) {
  stage.innerHTML = `
    <p class="label value"></p>
    <p>Two hosts read the prepared value: <output class="one"></output> <output class="two"></output></p>
    <div class="row"><button class="toggle">Toggle done</button><button class="rename">Rename</button></div>
    <p class="muted">label ran <output class="r-label"></output> times · summary ran <output class="r-summary"></output> times ·
      the value no draw reads ran <output class="r-unread"></output> times · draws of the first summary host: <output class="draws"></output></p>`;
  Object.assign(runs, { label: 0, summary: 0, unread: 0 });
  const store = new Store().register(Item);
  const item = store.local('item', 'i1', { name: 'Milk', done: false });

  // This draw reads the computed label twice, to show that the second read runs it again.
  const label = track(stage.querySelector('.label'), (host) => { host.textContent = item.label; host.title = item.label; });
  let draws = 0;
  const one = track(stage.querySelector('.one'), (host) => { host.textContent = `[${item.summary.initial}]`; draws += 1; });
  const two = track(stage.querySelector('.two'), (host) => { host.textContent = `(${item.summary.initial})`; });

  // The counters are plain numbers, so they are painted by hand once the draws have settled.
  const paint = async () => {
    await settled();
    for (const name of Object.keys(runs)) stage.querySelector(`.r-${name}`).textContent = runs[name];
    stage.querySelector('.draws').textContent = draws;
  };
  paint();
  stage.querySelector('.toggle').onclick = () => { store.apply(item, { patch: { done: !item.data.done } }); paint(); };
  stage.querySelector('.rename').onclick = () => { store.apply(item, { patch: { name: item.data.name === 'Milk' ? 'Bread' : 'Milk' } }); paint(); };

  return () => { label.disconnect(); one.disconnect(); two.disconnect(); };
}

export async function check(stage, { click, text, until }) {
  const see = () => `${text('.label')} ${text('.one')} ${text('.two')} / label ${text('.r-label')} summary ${text('.r-summary')} unread ${text('.r-unread')} draws ${text('.draws')}`;
  const shows = (want) => until(() => see() === want, want);
  await shows('☐ Milk [M] (M) / label 2 summary 1 unread 0 draws 1');
  click('.toggle');   // the summary runs again, gives an equal result, and its hosts are not redrawn
  await shows('☑ Milk [M] (M) / label 4 summary 2 unread 0 draws 1');
  click('.rename');
  await shows('☑ Bread [B] (B) / label 6 summary 3 unread 0 draws 2');
  return { ok: true, saw: see() };
}
