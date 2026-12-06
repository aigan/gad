// Identity: a doc is named by its kind and a key its source mints. The action below gives no
// key to tx.create, so the source makes one. Two hosts that ask for the same (kind, key) get
// the same object from the store.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
class List extends Doc { static kind = 'list'; static relations = { todos: { kind: 'todo', many: true } }; }

export default function demo(stage) {
  stage.innerHTML = `
    <p class="row"><button id="add">Add a todo</button></p>
    <div class="tabs">
      <section class="tab"><h4>ids, as one host reads them</h4><ul id="ids"></ul></section>
      <section class="tab"><h4>names, as another host reads them</h4><ul id="names"></ul></section>
    </div>
    <p class="muted">docs both hosts hold: <output id="held">0</output>, the same object in both: <output id="same"></output></p>`;
  const world = make_world({
    kinds: [Todo, List],
    docs: [{ kind: 'list', key: 'main', data: { todos: [] } }],
    actions: { list: { add({ name }, tx) {
      const todo = tx.create('todo', { name });            // no key given: the source mints it
      tx.set(this, { todos: [...this.data.todos, todo.key] });
    } } },
  });
  const { store } = world.tab('ann');

  // Two hosts. Each keeps the docs its own draw got, so the page can compare them.
  const got = { ids: [], names: [] };
  const compare = () => {
    stage.querySelector('#held').textContent = got.ids.length;
    stage.querySelector('#same').textContent = got.ids.length === got.names.length && got.ids.every((doc, i) => doc === got.names[i]);
  };
  const list_of = (id, line) => track(stage.querySelector(`#${id}`), (host) => {
    const [todos] = need(store.doc('list', 'main').todos);
    got[id] = todos.map((todo) => store.doc('todo', todo.key));
    host.replaceChildren(...got[id].map((todo) => Object.assign(document.createElement('li'), { textContent: line(todo) })));
    compare();
  });
  const views = [list_of('ids', (todo) => todo.id), list_of('names', (todo) => todo.data.name)];

  let n = 0;
  stage.querySelector('#add').onclick = () => store.doc('list', 'main').action('add', { name: `Todo ${++n}` }, { queue: true });
  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  await until(() => text('#same') === 'true', 'the empty list drawn');
  for (let i = 0; i < 3; i++) click('#add');
  await until(() => texts('#ids li').length === 3 && texts('#names li').length === 3 && text('#held') === '3', 'three todos in both hosts');
  const ids = texts('#ids li');
  const ok = ids.join() === 'todo#todo-1,todo#todo-2,todo#todo-3' && texts('#names li').join() === 'Todo 1,Todo 2,Todo 3' && text('#same') === 'true';
  return { ok, ids, names: texts('#names li'), same: text('#same') };
}
