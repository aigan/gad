// Create and link in one transaction. The action makes a todo and puts it in the list. tx.create
// returns the new doc's reference at once, so both changes travel as one tx, and no tab ever
// holds a list that names a todo it does not have.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { tap, line } from './wire.mjs';

class Todo extends Doc { static kind = 'todo'; }
class Todos extends Collection { static kind = 'todos'; }

const actions = { todos: {
  add({ name }, tx) {
    const todo = tx.create('todo', { name });            // {kind: 'todo', key: 'todo-1'}, usable now
    tx.members(this, [...this.members, todo]);
    return todo;
  },
} };

export default function demo(stage, { log }) {
  const panel = (name) => `<section class="tab" id="${name}"><h4>${name}</h4><ul></ul>
    <p class="muted">rows drawn before their todo arrived: <output class="bare">0</output></p></section>`;
  stage.innerHTML = `
    <div class="row"><input aria-label="Name of the new todo" value="Eggs"> <button id="add">Ann adds it</button></div>
    <div class="tabs">${panel('ann')}${panel('bo')}</div>`;
  const world = make_world({ kinds: [Todo, Todos], actions, docs: [
    { kind: 'todos', key: 'main', data: {}, members: [{ kind: 'todo', key: 't1' }, { kind: 'todo', key: 't2' }] },
    { kind: 'todo', key: 't1', data: { name: 'Milk' } },
    { kind: 'todo', key: 't2', data: { name: 'Bread' } },
  ] });

  // Each tab draws the list's rows, and counts every row it had to draw without the todo's data.
  const views = ['ann', 'bo'].map((name) => {
    const tab = tap(world.tab(name, { start: false }), (dir, msg) => { if (msg.type === 'tx') log(name, line(dir, msg)); });
    const ul = stage.querySelector(`#${name} ul`);
    let bare = 0;
    const view = track(ul, () => {
      const shown = tab.store.doc('todos', 'main').combined();
      if (!shown) return;                                  // the list itself has not arrived
      ul.replaceChildren(...shown.rows.map((row) => {
        if (!row.doc.data) stage.querySelector(`#${name} .bare`).textContent = ++bare;
        return Object.assign(document.createElement('li'), { textContent: row.doc.data?.name ?? '…' });
      }));
    });
    return { tab, view };
  });

  stage.querySelector('#add').onclick = () => views[0].tab.store.doc('todos', 'main').action('add', { name: stage.querySelector('input').value }, { queue: true });
  return () => { for (const { view } of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until, sleep, lines }) {
  await until(() => texts('#ann li').length === 2 && texts('#bo li').length === 2, 'both lists drawn');
  const sent = lines().length;
  click('#add');
  await until(() => texts('#ann li').length === 3 && texts('#bo li').length === 3, 'the new row in both tabs');
  await sleep(100);
  const wire = lines().slice(sent);
  const both = (l) => l.includes('todo/todo-1') && l.includes('todos/main');
  const saw = { ann: texts('#ann li').join(', '), bo: texts('#bo li').join(', '), bare: `${text('#ann .bare')} ${text('#bo .bare')}`, wire };
  return { ok: saw.ann === 'Milk, Bread, Eggs' && saw.bo === saw.ann && saw.bare === '0 0' && wire.length === 2 && wire.every(both), ...saw };
}
