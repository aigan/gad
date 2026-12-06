// Computed values and derived docs stay live. `label` is a value a todo computes from its data.
// A group is a derived doc: its data is computed from the list and its todos, it has no source,
// and it is never subscribed. Both follow a change another tab makes.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc {
  static kind = 'todo';
  static computed = { label() { const data = this.data; return data && `${data.done ? '☑' : '☐'} ${data.name}`; } };
}
class List extends Doc { static kind = 'list'; static relations = { todos: { kind: 'todo', many: true } }; }
// The key says which group: 'open' or 'done'. A kind whose computed has `data` is a derived doc.
class Group extends Doc {
  static kind = 'group';
  static computed = {
    data() {
      const todos = this.store.doc('list', 'main').todos;       // undefined until all of it is here
      return todos && Object.freeze({ labels: todos.filter((todo) => todo.data.done === (this.key === 'done')).map((todo) => todo.label) });
    },
  };
}

export default function demo(stage) {
  stage.innerHTML = `<div class="tabs">
    <section class="tab" id="ann"><h4>ann</h4>
      <div class="groups"><p>open: <span class="open"></span></p><p>done: <span class="done"></span></p></div>
      <p class="muted">ann's link subscribes: <output class="subs"></output></p></section>
    <section class="tab" id="bo"><h4>bo</h4><p class="muted">Bo ticks a todo:</p><div class="row todos"></div></section>
  </div>`;
  const world = make_world({ kinds: [Todo, List, Group], docs: [
    { kind: 'list', key: 'main', data: { todos: ['t1', 't2', 't3'] } },
    { kind: 'todo', key: 't1', data: { name: 'Milk', done: false } },
    { kind: 'todo', key: 't2', data: { name: 'Bread', done: false } },
    { kind: 'todo', key: 't3', data: { name: 'Eggs', done: true } },
  ] });
  const ann = world.tab('ann');
  const bo = world.tab('bo');

  // Ann's draw reads only the two derived docs, like any doc.
  const groups = stage.querySelector('#ann .groups');
  const ann_view = track(groups, () => {
    const [open, done] = need(ann.store.doc('group', 'open').data, ann.store.doc('group', 'done').data);
    groups.querySelector('.open').textContent = `${open.labels.length}: ${open.labels.join(', ')}`;
    groups.querySelector('.done').textContent = `${done.labels.length}: ${done.labels.join(', ')}`;
    // What the link holds a subscription for: the docs the groups were computed from, no group.
    stage.querySelector('#ann .subs').textContent = [...ann.link.wants.keys()].sort().join(', ');
  });

  // Bo's tab draws each todo's computed label on a button that toggles it.
  const row = stage.querySelector('#bo .todos');
  const bo_view = track(row, () => {
    const [todos] = need(bo.store.doc('list', 'main').todos);
    row.replaceChildren(...todos.map((todo) => Object.assign(document.createElement('button'), {
      textContent: todo.label, onclick: () => todo.action('set', { done: !todo.data.done }, { queue: true }) })));
  });

  return () => { ann_view.disconnect(); bo_view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const ann = () => `open ${text('#ann .open')} · done ${text('#ann .done')}`;
  await until(() => ann() === 'open 2: ☐ Milk, ☐ Bread · done 1: ☑ Eggs' && text('#bo .todos'), 'the groups and the buttons drawn');
  const subs = text('#ann .subs');
  click('☐ Milk');
  await until(() => ann() === 'open 1: ☐ Bread · done 2: ☑ Milk, ☑ Eggs', 'the groups after bo ticked Milk');
  click('☑ Eggs');
  await until(() => ann() === 'open 2: ☐ Bread, ☐ Eggs · done 1: ☑ Milk', 'the groups after bo unticked Eggs');
  return { ok: subs === 'list/main, todo/t1, todo/t2, todo/t3' && text('#ann .subs') === subs, subs, ann: ann() };
}
