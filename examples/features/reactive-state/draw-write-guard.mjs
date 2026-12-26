// The development guard. This draw makes a mistake: it acknowledges the todo it draws, which
// writes the doc. With development checks on, that write throws and names the doc and the field.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { track, configure } from '../../../gad/track.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p><label><input type="checkbox" id="development" checked> configure({ development: true })</label></p>
    <p class="value" id="guarded"></p>
    <p>The write in the draw: <output id="outcome"></output></p>
    <div class="row"><button id="edit">Change the todo</button></div>`;
  const store = new Store().register(Todo);
  const todo = store.local('todo', 't1', { name: 'Buy milk', n: 1 });

  const host = stage.querySelector('#guarded');
  const view = track(host, () => {
    host.textContent = `${todo.data.name} (version ${todo.data.n})`;
    // The mistake. A page catches nothing here: the throw becomes the draw's error and is
    // reported. This demo catches it only to show its message.
    let outcome = 'went through, and nothing said so';
    try { todo.acknowledge(); } catch (error) { outcome = error.message; }
    stage.querySelector('#outcome').textContent = outcome;
  });

  // The setting is the page's, for every host on it.
  const box = stage.querySelector('#development');
  configure({ development: true });
  box.onchange = () => { configure({ development: box.checked }); view.request_update(); };
  stage.querySelector('#edit').onclick = () => store.apply(todo, { patch: { n: todo.data.n + 1 } });

  // These pages run with the checks on: leave them so.
  return () => { configure({ development: true }); view.disconnect(); };
}

export async function check(stage, { click, text, until }) {
  const refused = 'a draw wrote todo#t1.acknowledged: draws are free of side effects';
  const on = text('#outcome');
  click('#development');
  await until(() => text('#outcome') === 'went through, and nothing said so', 'the write let through');
  click('#edit');
  await until(() => text('#guarded') === 'Buy milk (version 2)', 'the change drawn');
  const off = text('#outcome');
  click('#development');
  await until(() => text('#outcome') === refused, 'the write refused again');
  return { ok: on === refused && off === 'went through, and nothing said so', on, off };
}
