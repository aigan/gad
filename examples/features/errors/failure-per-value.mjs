// Failure per value. A todo's `label` throws for a name ending in "!". The list's `summary`
// reads every label, so it fails too, and its error carries the path through both values.
import { Doc } from '../../../gad/doc.mjs';
import { configure, need, row, track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc {
  static kind = 'todo';
  static computed = {
    label() {
      const d = this.data;
      if (!d) return undefined;
      if (d.name.endsWith('!')) throw new Error('a name cannot end in !');
      return d.name;
    },
    size() { return this.data?.name.length; },   // another value of the same doc
  };
}
class List extends Doc {
  static kind = 'list';
  static computed = {
    summary() {
      const labels = this.data?.todos.map((key) => this.store.doc('todo', key).label);
      return labels && !labels.includes(undefined) ? labels.join(', ') : undefined;
    },
  };
}

export default function demo(stage) {
  // row() reports what it catches. The page has one reporter; this one hands the error to the host's demo.
  configure({ report: (error, handle) => handle.host.dispatchEvent(new CustomEvent('gad-report', { bubbles: true, detail: { error, handle } })) });
  stage.innerHTML = `
    <div class="row"><label>Bread is now <input id="name" value="Bread!" size="10"></label> <button id="rename">Rename</button></div>
    <ul id="rows"></ul>
    <p>summary: <span id="summary"></span></p>`;
  const world = make_world({ kinds: [Todo, List], docs: [
    { kind: 'list', key: 'l1', data: { todos: ['t1', 't2', 't3'] } },
    { kind: 'todo', key: 't1', data: { name: 'Milk' } },
    { kind: 'todo', key: 't2', data: { name: 'Bread' } },
    { kind: 'todo', key: 't3', data: { name: 'Eggs' } },
  ] });
  const { store } = world.tab('ann');
  // What a failed value draws: the message and the path the error took, innermost value first.
  const failed = (error) => `failed: ${error.message}, through ${error.provenance.join(' → ')}`;

  const rows = stage.querySelector('#rows');
  const view = track(rows, () => {
    const [list] = need(store.doc('list', 'l1').data);
    const todos = list.todos.map((key) => store.doc('todo', key));
    need(...todos.map((todo) => todo.data));
    // Each label is read inside row(), so a throw costs that label and nothing else.
    rows.replaceChildren(...todos.map((todo) => Object.assign(document.createElement('li'),
      { textContent: `${row(() => todo.label, failed)} · ${todo.size} letters` })));
    stage.querySelector('#summary').textContent = row(() => need(store.doc('list', 'l1').summary)[0], failed);
  });

  stage.querySelector('#rename').onclick = () => store.doc('todo', 't2').action('set', { name: stage.querySelector('#name').value });
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, texts, until }) {
  await until(() => text('#summary') === 'Milk, Bread, Eggs', 'the list');
  const first = texts('#rows li');
  click('#rename');
  await until(() => text('#summary').startsWith('failed'), 'the failure');
  const broken = { rows: texts('#rows li'), summary: text('#summary'), state: stage.querySelector('#rows').dataset.gadState ?? '' };
  type('#name', 'Rye');
  click('#rename');
  await until(() => text('#summary') === 'Milk, Rye, Eggs', 'the mended list');
  const mended = texts('#rows li');
  const ok = first.join('|') === 'Milk · 4 letters|Bread · 5 letters|Eggs · 4 letters'
    && broken.rows.join('|') === 'Milk · 4 letters|failed: a name cannot end in !, through todo#t2.label · 6 letters|Eggs · 4 letters'
    && broken.summary === 'failed: a name cannot end in !, through todo#t2.label → list#l1.summary' && broken.state === ''
    && mended.join('|') === 'Milk · 4 letters|Rye · 3 letters|Eggs · 4 letters';
  return { ok, first, broken, mended };
}
