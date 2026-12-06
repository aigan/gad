// A kind is a plain class the page registers. The hub side of a kind is a plain object of
// actions. An action is called with a frozen view of the doc as `this` and a transaction `tx`;
// everything it does through tx is committed together when it returns.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

// The page's side: two kinds.
class Todo extends Doc { static kind = 'todo'; }
class List extends Doc { static kind = 'list'; static relations = { todos: { kind: 'todo', many: true } }; }

// The hub's side: the actions of kind `list`, handed to the source.
const list_actions = {
  add({ name }, tx) {
    const todo = tx.create('todo', { name });                    // a new doc …
    tx.set(this, { todos: [...this.data.todos, todo.key] });     // … and a change to this one
    return { frozen: Object.isFrozen(this) && Object.isFrozen(this.data) };
  },
};

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <p class="row"><input id="name" aria-label="New todo" value="Water the plants"><button id="add">Ann adds it</button></p>
    <div class="tabs"></div>`;
  const world = make_world({
    kinds: [Todo, List],
    docs: [{ kind: 'list', key: 'main', data: { todos: [] } }],
    actions: { list: list_actions },
  });
  const views = ['ann', 'bo'].map((name) => {
    const { store } = world.tab(name);
    const tab = Object.assign(document.createElement('section'), { className: 'tab', id: name });
    tab.innerHTML = `<h4>${name}</h4><ul></ul><p class="muted">versions: <output></output></p>`;
    stage.querySelector('.tabs').append(tab);
    return track(tab, () => {
      const list = store.doc('list', 'main');
      const [todos] = need(list.todos);
      tab.querySelector('ul').replaceChildren(...todos.map((todo) => Object.assign(document.createElement('li'), { textContent: todo.data.name })));
      // Each doc carries the version of the transaction that last changed it.
      tab.querySelector('output').textContent = [list, ...todos].map((doc) => `${doc.id} ${doc.version.ver_g}`).join(', ');
    });
  });

  stage.querySelector('#add').onclick = () => {
    const before = world.source.ver_g;
    world.tabs[0].store.doc('list', 'main').action('add', { name: stage.querySelector('#name').value }).then(
      (result) => log(`add: this was frozen: ${result.frozen}; the source committed ${world.source.ver_g - before} transaction`),
      (refusal) => log(`add was refused: ${refusal.why ?? refusal.message}`));   // a press while one is still pending
  };
  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until, lines }) {
  await until(() => text('#ann output') && text('#bo output'), 'both tabs drawn');
  click('#add');
  await until(() => texts('#ann li').length === 1 && texts('#bo li').length === 1 && lines().length === 1, 'the todo in both tabs');
  const versions = text('#bo output');
  const [, list_g, todo_g] = versions.match(/^list#main (\d+), todo#todo-1 (\d+)$/) ?? [];
  const ok = texts('#bo li')[0] === 'Water the plants' && list_g !== undefined && list_g === todo_g && text('#ann output') === versions
    && lines()[0] === 'add: this was frozen: true; the source committed 1 transaction';
  return { ok, versions, lines: lines() };
}
