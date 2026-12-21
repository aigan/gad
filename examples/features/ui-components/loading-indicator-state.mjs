// The loading state of one component. Each button opens a new tab whose list has to read its
// todos first. The host is marked initiating at once and loading only after Gad's one delay, and keeps
// what it showed.
import { Doc, UPDATING_AFTER_MS } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="fast">Open a tab: the source answers at once</button>
      <button id="slow">Open a tab: the source takes 1.6 s</button></div>
    <p class="muted">The one delay is ${UPDATING_AFTER_MS} ms.</p>
    <div class="tabs"></div>`;
  let wait_ms = 0;
  const world = make_world({ kinds: [Todo],
    docs: ['Sow beans', 'Mend the fence'].map((name, i) => ({ kind: 'todo', key: `t${i + 1}`, data: { name } })),
    source: { load: () => (wait_ms ? sleep(wait_ms) : undefined) } });   // a read that takes time
  const views = [];

  const open = (ms) => {
    wait_ms = ms;
    const n = views.length + 1;
    const { store } = world.tab(`tab${n}`);
    const tab = document.createElement('section');
    tab.className = 'tab';
    tab.innerHTML = `<h4>tab ${n}</h4><ul><li class="muted">(what the host showed before)</li></ul>
      <p class="muted">data-gad-state seen: <output></output></p>`;
    stage.querySelector('.tabs').append(tab);
    const [list, seen] = [tab.querySelector('ul'), tab.querySelector('output')];

    // track sets data-gad-state and aria-busy on the host; no draw runs for it. The page's
    // stylesheet shows the attribute's value after the host, and this observer lists every value.
    let last = '';
    const watch = new MutationObserver(() => {
      const now = list.dataset.gadState ? `${list.dataset.gadState} (aria-busy ${list.getAttribute('aria-busy')})` : 'none';
      if (now !== last) seen.textContent += `${last = now} `;
    });
    watch.observe(list, { attributeFilter: ['data-gad-state'] });

    // need() throws WAIT while a todo's data is missing: the host keeps the DOM it has.
    const view = track(list, () => {
      const todos = need(...['t1', 't2'].map((key) => store.doc('todo', key).data));
      list.replaceChildren(...todos.map((todo) => Object.assign(document.createElement('li'), { textContent: todo.name })));
    });
    views.push(() => { watch.disconnect(); view.disconnect(); });
  };
  stage.querySelector('#fast').onclick = () => open(0);
  stage.querySelector('#slow').onclick = () => open(1600);
  return () => { views.forEach((stop) => stop()); world.stop(); };
}

export async function check(stage, { click, text, texts, until, sleep: pause }) {
  const tab = (n) => `.tab:nth-child(${n})`;
  const list = (n) => stage.querySelector(`${tab(n)} ul`);
  click('#fast');
  await until(() => texts(`${tab(1)} li`).join('|') === 'Sow beans|Mend the fence', 'the fast tab drawn');
  const fast = text(`${tab(1)} output`);
  click('#slow');
  const t0 = performance.now();
  await pause(300);   // well inside the one delay: marked initiating, not yet loading
  const early = { state: list(2).dataset.gadState ?? '', rows: texts(`${tab(2)} li`) };
  await until(() => list(2).dataset.gadState === 'loading', 'the slow tab marked loading');
  const late = { after_ms: Math.round(performance.now() - t0), busy: list(2).getAttribute('aria-busy'), rows: texts(`${tab(2)} li`) };
  await until(() => texts(`${tab(2)} li`).join('|') === 'Sow beans|Mend the fence' && !list(2).dataset.gadState, 'the slow tab drawn and unmarked');
  const end = { busy: list(2).hasAttribute('aria-busy'), seen: text(`${tab(2)} output`) };
  const kept = '(what the host showed before)';
  const ok = fast === 'initiating (aria-busy null) none' && early.state === 'initiating' && early.rows[0] === kept
    && late.after_ms >= UPDATING_AFTER_MS - 50 && late.busy === 'true' && late.rows[0] === kept
    && end.busy === false && end.seen === 'initiating (aria-busy null) loading (aria-busy true) none';
  return { ok, fast, early, late, end };
}
