// Creating a doc inside an action. `add` makes the new todo and lists it in one transaction, so
// no tab ever sees a list that names a todo it was not sent, or a todo no list names.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
class List extends Collection { static kind = 'list'; }

// One tab: the list's rows, each with the number of the source transaction that last wrote it.
function reader(tab, panel) {
  return track(panel.querySelector('.view'), () => {
    const list = tab.store.doc('list', 'main');
    const [todos] = need(list.member_docs);
    const rows = todos.map((todo) => { const [data] = need(todo.data); return `${data.name} (tx ${todo.version.ver_g})`; });
    panel.querySelector('.list').textContent = `list of ${todos.length} (tx ${list.version.ver_g})`;
    panel.querySelector('ul').replaceChildren(...rows.map((row) => Object.assign(document.createElement('li'), { textContent: row })));
  });
}

export default function demo(stage) {
  const world = make_world({
    kinds: [Todo, List],
    docs: [
      { kind: 'todo', key: 't1', data: { name: 'Milk' } },
      { kind: 'list', key: 'main', data: {}, members: [{ kind: 'todo', key: 't1' }] },
    ],
    actions: { list: {
      // One action, one transaction: tx.create returns the new doc's {kind, key}; tx.members lists it.
      add({ name }, tx) {
        const todo = tx.create('todo', { name });
        tx.members(this, [...this.members, todo]);
        return todo.key;
      },
    } },
  });
  const panel = (name) => `<section class="tab" id="${name}"><h4>${name}</h4>
    <div class="view"><p class="muted list"></p><ul></ul></div></section>`;
  stage.innerHTML = `<div class="tabs">${panel('ann')}${panel('bo')}</div>
    <p class="row"><input id="name" aria-label="Name of the new todo" value="Bread"> <button id="add">Ann adds it</button></p>
    <p class="muted">the action answered with the key: <output id="key"></output></p>`;
  const $ = (selector) => stage.querySelector(selector);
  const ann = world.tab('ann');
  const views = [reader(ann, $('#ann')), reader(world.tab('bo'), $('#bo'))];
  $('#add').onclick = async () => {
    $('#key').textContent = await ann.store.doc('list', 'main').action('add', { name: $('#name').value }, { queue: true });
  };
  return () => { views.forEach((view) => view.disconnect()); world.stop(); };
}

export async function check(stage, { click, type, text, texts, until }) {
  await until(() => texts('#ann li').length === 1 && texts('#bo li').length === 1, 'both lists drawn');
  const before = { list: text('#ann .list'), rows: texts('#ann li') };
  type('#name', 'Bread');
  click('#add');
  await until(() => texts('#ann li').length === 2 && texts('#bo li').length === 2 && text('#key') !== '', 'the new row in both tabs');
  const after = { ann_list: text('#ann .list'), ann: texts('#ann li'), bo_list: text('#bo .list'), bo: texts('#bo li'), key: text('#key') };
  const ok = before.list === 'list of 1 (tx 1)' && before.rows.join() === 'Milk (tx 1)'
    && after.ann_list === 'list of 2 (tx 2)' && after.ann.join() === 'Milk (tx 1),Bread (tx 2)'
    && after.bo_list === after.ann_list && after.bo.join() === after.ann.join() && after.key.startsWith('todo-');
  return { ok, before, after };
}
