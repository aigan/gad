// The report hook. configure({report}) names the one function that hears every error a draw
// or a row threw, with the handle of the host it came from. This page gives it to the demo
// that holds the host, which writes a line. doc.explain(name) then says why the value failed.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { configure, track } from '../../../gad/track.mjs';

class Todo extends Doc {
  static kind = 'todo';
  static computed = {
    label() {
      if (this.data.name.endsWith('!')) throw new Error('a name cannot end in !');
      return this.data.name;
    },
  };
}

export default function demo(stage) {
  // One reporter for the whole page, set once and for every host. It passes the error on as a
  // DOM event from the host, so the part of the page that holds the host can show it.
  configure({ report: (error, handle) => handle.host.dispatchEvent(new CustomEvent('gad-report', { bubbles: true, detail: { error, handle } })) });
  stage.innerHTML = `
    <div id="hook">
      <p class="value" id="line"></p>
      <div class="row"><label>Name <input id="name" value="Milk!" size="10"></label> <button id="rename">Rename</button>
        <button id="explain">Explain label</button></div>
      <p class="muted">reported errors: <output id="count">0</output></p><ul id="reports"></ul>
      <p id="why" class="muted"></p>
    </div>`;
  const store = new Store().register(Todo);
  const todo = store.local('todo', 't1', { name: 'Milk' });

  // The listener sits on an element of this run of the demo, so Reset drops it.
  stage.querySelector('#hook').addEventListener('gad-report', ({ detail: { error, handle } }) => {
    stage.querySelector('#reports').append(Object.assign(document.createElement('li'), { textContent: `${handle.name}: ${error.message}` }));
    stage.querySelector('#count').textContent = stage.querySelectorAll('#reports li').length;
  });

  // No row() and no try: when label throws, the draw throws, and track reports it.
  const line = stage.querySelector('#line');
  const view = track(line, () => { line.textContent = todo.label; }, { name: 'todo-line' });

  stage.querySelector('#rename').onclick = () => store.apply(todo, { patch: { name: stage.querySelector('#name').value } });
  stage.querySelector('#explain').onclick = () => {
    const told = todo.explain('label');
    stage.querySelector('#why').textContent = `${told.name} read ${told.inputs.join(', ')}; `
      + (told.error ? `it threw "${told.error.message}", through ${told.provenance.join(' → ')}` : `its value is "${told.value}"`);
  };
  return () => view.disconnect();
}

export async function check(stage, { click, type, text, texts, until, sleep }) {
  const first = { line: text('#line'), count: text('#count') };
  click('#rename');
  await until(() => text('#count') === '1', 'the report');
  await sleep(50);
  const broken = { line: text('#line'), reports: texts('#reports li'), state: stage.querySelector('#line').dataset.gadState };
  click('#explain');
  const why = text('#why');
  type('#name', 'Oat milk');
  click('#rename');
  await until(() => text('#line') === 'Oat milk', 'the mended line');
  click('#explain');
  const mended = { count: text('#count'), why: text('#why'), state: stage.querySelector('#line').dataset.gadState ?? '' };
  const ok = first.line === 'Milk' && first.count === '0'
    && broken.line === 'Milk' && broken.reports.join('|') === 'todo-line: a name cannot end in !' && broken.state === 'error'
    && why === 'todo#t1.label read todo#t1.doc_db; it threw "a name cannot end in !", through todo#t1.label'
    && mended.count === '1' && mended.why === 'todo#t1.label read todo#t1.doc_db; its value is "Oat milk"' && mended.state === '';
  return { ok, first, broken, why, mended };
}
