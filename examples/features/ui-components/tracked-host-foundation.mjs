// What a component stands on. One <ul> drawn by track(): it redraws when a todo it read changes,
// track writes data-gad-state and aria-busy on it, and row() keeps one failing row to itself.
import { Doc } from '../../../gad/doc.mjs';
import { configure, track, need, row } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc {
  static kind = 'todo';
  static computed = { label() {
    if (this.data.name.endsWith('!')) throw new Error('a name cannot end in !');
    return `${this.data.done ? '☑' : '☐'} ${this.data.name}`;
  } };
}
const KEYS = ['t1', 't2', 't3'];
const li = (props) => Object.assign(document.createElement('li'), props);

export default function demo(stage, { log }) {
  // row() reports what it caught to the page's one report hook; this demo writes it under itself.
  configure({ report: (error, handle) => log(`reported by <${handle.name}>: ${error.message}`) });
  stage.innerHTML = `
    <ul id="list"></ul>
    <p class="muted">draws: <output id="draws">0</output> · data-gad-state seen: <output id="seen"></output></p>
    <div class="row"><button id="toggle">Tick Sow beans</button><button id="slow">Tick it on a slow hub: 0.4 s</button>
      <button id="break">Rename Mend the fence to Mend the fence!</button></div>`;
  const world = make_world({ kinds: [Todo], docs: [
    { kind: 'todo', key: 't1', data: { name: 'Sow beans', done: false } },
    { kind: 'todo', key: 't2', data: { name: 'Mend the fence', done: false } },
    { kind: 'todo', key: 't3', data: { name: 'Call mom', done: true } },
  ] });
  const { store } = world.tab('ann');
  const list = stage.querySelector('#list');

  // The draw: read the docs, build the rows. No renderer, no properties, nothing subscribed by hand.
  let draws = 0;
  const view = track(list, () => {
    const todos = KEYS.map((key) => store.doc('todo', key));
    need(...todos.map((todo) => todo.data));
    list.replaceChildren(...todos.map((todo) => row(
      () => li({ textContent: todo.label }),                                    // may throw
      (error) => li({ className: 'error', textContent: `failed: ${error.message}` }),   // drawn in its place
    )));
    stage.querySelector('#draws').textContent = ++draws;
  });

  // track writes the attribute without a draw, so the demo watches the element to list its values.
  let last = '';
  const seen = new MutationObserver(() => {
    const now = list.dataset.gadState ?? '';
    if (now && now !== last) stage.querySelector('#seen').textContent += `${now} (aria-busy ${list.getAttribute('aria-busy')}) `;
    last = now;
  });
  seen.observe(list, { attributeFilter: ['data-gad-state'] });

  const set = (key, patch) => store.doc('todo', key).action('set', patch, { queue: true });
  stage.querySelector('#toggle').onclick = () => set('t1', { done: !store.doc('todo', 't1').data.done });
  stage.querySelector('#slow').onclick = () => {
    world.slow(400);   // the action's job stays open while its messages cross
    set('t1', { done: !store.doc('todo', 't1').data.done }).finally(() => world.slow(0));
  };
  stage.querySelector('#break').onclick = () => set('t2', { name: 'Mend the fence!' });
  return () => { seen.disconnect(); view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until, lines }) {
  const state = () => stage.querySelector('#list').dataset.gadState ?? '';
  await until(() => texts('#list li').length === 3, 'the list drawn');
  const first = { rows: texts('#list li'), draws: Number(text('#draws')) };
  click('#toggle');
  await until(() => texts('#list li')[0] === '☑ Sow beans', 'the tick drawn');
  await until(() => state() === '', 'the job over');
  const ticked = Number(text('#draws'));
  click('#slow');
  await until(() => state() === 'updating', 'updating on the host');
  const busy = stage.querySelector('#list').getAttribute('aria-busy');
  await until(() => texts('#list li')[0] === '☐ Sow beans' && state() === '', 'the slow tick drawn and the mark gone');
  const slow_ticked = Number(text('#draws'));
  click('#break');
  await until(() => texts('#list li')[1] === 'failed: a name cannot end in !', 'the failing row');
  const broken = texts('#list li');
  const ok = first.rows.join('|') === '☐ Sow beans|☐ Mend the fence|☑ Call mom' && ticked === first.draws + 1 && slow_ticked === ticked + 1
    && busy === 'true' && text('#seen') === Array(3).fill('updating (aria-busy true)').join(' ')
    && broken[0] === '☐ Sow beans' && broken[2] === '☑ Call mom'
    && lines().some((line) => line === 'reported by <ul>: a name cannot end in !');
  return { ok, first, ticked, slow_ticked, busy, seen: text('#seen'), broken, log: lines() };
}
