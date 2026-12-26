// Three hosts read one doc. A change queues each of them, and one shared flush draws them, each
// in its own try. The middle host throws while the count is odd: its siblings are drawn all the
// same. Three changes made in one click are one draw per host.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { configure, track } from '../../../gad/track.mjs';

class Counter extends Doc { static kind = 'counter'; }

export default function demo(stage) {
  // configure() is for the whole page: the report becomes an event on the host that failed, so each demo hears only its own.
  configure({ report: (error, handle) => handle.host.dispatchEvent(new CustomEvent('gad-report', { detail: { error, handle } })) });
  stage.innerHTML = `
    <div class="tabs">${['a', 'b', 'c'].map((id) => `<section class="tab"><h4>host ${id}</h4>
      <p class="value" id="${id}"></p><p class="muted">draws: <output id="${id}-draws"></output></p></section>`).join('')}</div>
    <div class="row"><button id="one">Add 1</button><button id="three">Add 1, three times in one click</button></div>`;
  const store = new Store().register(Counter);
  const counter = store.local('counter', 'c1', { n: 0 });

  const views = ['a', 'b', 'c'].map((id) => {
    const host = stage.querySelector(`#${id}`);
    let draws = 0;
    return track(host, () => {
      stage.querySelector(`#${id}-draws`).textContent = ++draws;
      const { n } = counter.data;
      if (id === 'b' && n % 2) throw new Error(`host b cannot draw ${n}`);
      host.textContent = `n = ${n}`;
    });
  });

  const add = () => store.apply(counter, { patch: { n: counter.data.n + 1 } });
  stage.querySelector('#one').onclick = add;
  stage.querySelector('#three').onclick = () => { add(); add(); add(); };
  return () => { for (const view of views) view.disconnect(); };
}

export async function check(stage, { click, text, until }) {
  const host = (id) => `${text(`#${id}`)} [${stage.querySelector(`#${id}`).dataset.gadState ?? ''}] draws ${text(`#${id}-draws`)}`;
  const now = () => ['a', 'b', 'c'].map(host).join(' | ');
  const saw = { first: now() };
  click('#three');
  await until(() => text('#c') === 'n = 3', 'host c drawn');
  saw.three = now();
  click('#one');
  await until(() => text('#c') === 'n = 4', 'host c drawn again');
  saw.four = now();
  const ok = saw.first === 'n = 0 [] draws 1 | n = 0 [] draws 1 | n = 0 [] draws 1'
    && saw.three === 'n = 3 [] draws 2 | n = 0 [error] draws 2 | n = 3 [] draws 2'
    && saw.four === 'n = 4 [] draws 3 | n = 4 [] draws 3 | n = 4 [] draws 3';
  return { ok, ...saw };
}
