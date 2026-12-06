// explain(name) runs one computed value of a doc and says what came out, which stored fields
// of which docs it read, and, when it threw, the path the failure took.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc {
  static kind = 'todo';
  static computed = { label() {
    if (this.data.name.endsWith('!')) throw new Error('a name cannot end in !');
    return `${this.data.done ? '☑' : '☐'} ${this.data.name}`;
  } };
}
class List extends Doc {
  static kind = 'list';
  static relations = { todos: { kind: 'todo', many: true } };
  static computed = {
    percent_done() { const todos = this.todos; return todos && Math.round(100 * todos.filter((todo) => todo.data.done).length / todos.length); },
    summary() { return this.todos && this.todos.map((todo) => todo.label).join(', '); },   // reads another computed value
  };
}

export default function demo(stage) {
  stage.innerHTML = `
    <p>percent_done: <output id="percent"></output> <button data-why="percent_done">Why?</button></p>
    <p>summary: <output id="summary"></output> <button data-why="summary">Why?</button></p>
    <p class="row"><button id="break">Rename t2 to Mend the fence!</button><button id="mend">Rename it back</button></p>
    <dl id="told"></dl>`;
  const world = make_world({ kinds: [Todo, List], docs: [
    { kind: 'list', key: 'main', data: { todos: ['t1', 't2'] } },
    { kind: 'todo', key: 't1', data: { name: 'Sow beans', done: true } },
    { kind: 'todo', key: 't2', data: { name: 'Mend the fence', done: false } },
  ] });
  const { store } = world.tab('ann');
  const list = () => store.doc('list', 'main');

  const view = track(stage.querySelector('#percent'), (host) => {
    const [percent] = need(list().percent_done);
    host.textContent = `${percent}%`;
    const summary = stage.querySelector('#summary');
    // A computed value that throws is caught here, so the rest of the draw stands.
    try { summary.className = ''; summary.textContent = list().summary; } catch (error) { summary.className = 'error'; summary.textContent = `failed: ${error.message}`; }
  });

  for (const button of stage.querySelectorAll('[data-why]')) button.onclick = () => {
    const told = list().explain(button.dataset.why);
    const rows = [['name', told.name], 'error' in told ? ['error', told.error.message] : ['value', JSON.stringify(told.value)],
      ['inputs', told.inputs.join(', ')], ...('error' in told ? [['provenance', told.provenance.join(' → ')]] : [])];
    stage.querySelector('#told').replaceChildren(...rows.flatMap(([term, text]) => [
      Object.assign(document.createElement('dt'), { textContent: term }),
      Object.assign(document.createElement('dd'), { textContent: text, id: `told-${term}` })]));
  };
  const rename = (name) => store.doc('todo', 't2').action('set', { name }, { queue: true });
  stage.querySelector('#break').onclick = () => rename('Mend the fence!');
  stage.querySelector('#mend').onclick = () => rename('Mend the fence');
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  await until(() => text('#percent') === '50%' && text('#summary') === '☑ Sow beans, ☐ Mend the fence', 'the first draw');
  click('[data-why=percent_done]');
  const percent = texts('#told dd');
  click('[data-why=summary]');
  const summary = texts('#told dd');
  click('#break');
  await until(() => text('#summary') === 'failed: a name cannot end in !', 'the failure drawn');
  const still = text('#percent');
  click('[data-why=summary]');
  const broken = texts('#told dd');
  click('#mend');
  await until(() => text('#summary') === '☑ Sow beans, ☐ Mend the fence', 'the summary mended');
  const ok = percent.join('|') === 'list#main.percent_done|50|list#main.doc_db, todo#t1.doc_db, todo#t2.doc_db'
    && summary[1] === '"☑ Sow beans, ☐ Mend the fence"'
    && broken[0] === 'list#main.summary' && broken[1] === 'a name cannot end in !' && broken[3] === 'todo#t2.label → list#main.summary'
    && still === '50%';
  return { ok, percent, summary, broken, still };
}
