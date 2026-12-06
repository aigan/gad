// Derived values are computed, never stored. A group's percent_done is a function over its
// todos. Ticking a todo changes the percentage, and the group's doc at the source does not change.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
class Group extends Doc {
  static kind = 'group';
  // data.todos holds keys; the relation makes group.todos the todo docs (undefined until all are here).
  static relations = { todos: { kind: 'todo', many: true } };
  static computed = {
    percent_done() { const todos = this.todos; return todos && Math.round(100 * todos.filter((todo) => todo.data.done).length / todos.length); },
  };
}

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value"><span id="name"></span>: <output id="percent"></output> done</p>
    <ul id="todos"></ul>
    <p class="muted">the group as the source stores it: <code id="stored"></code> at version <output id="version"></output></p>
    <p class="row"><button id="why">What did percent_done read?</button> <output id="inputs" class="muted"></output></p>`;
  const $ = (selector) => stage.querySelector(selector);
  const world = make_world({ kinds: [Todo, Group], docs: [
    { kind: 'group', key: 'g1', data: { name: 'Garden', todos: ['t1', 't2'] } },
    { kind: 'todo', key: 't1', data: { name: 'Sow beans', done: true } },
    { kind: 'todo', key: 't2', data: { name: 'Mend the fence', done: false } },
  ] });
  const { store } = world.tab('ann');
  const group = () => store.doc('group', 'g1');

  const view = track($('#todos'), (ul) => {
    const [percent, todos] = need(group().percent_done, group().todos);
    $('#name').textContent = group().data.name;
    $('#percent').textContent = `${percent}%`;
    ul.replaceChildren(...todos.map((todo) => {
      const li = Object.assign(document.createElement('li'), { textContent: `${todo.data.done ? '☑' : '☐'} ${todo.data.name} ` });
      li.append(Object.assign(document.createElement('button'), { textContent: todo.data.done ? 'Untick' : 'Tick', id: `tick-${todo.key}`,
        onclick: () => todo.action('set', { done: !todo.data.done }, { queue: true }) }));
      return li;
    }));
    // The source's own copy of the group, read on every draw: it has no percentage to go stale.
    const stored = world.source.view('group', 'g1');
    $('#stored').textContent = JSON.stringify(stored.data);
    $('#version').textContent = stored.version.ver_g;
  });

  // explain(name) runs the value once more and lists every stored field it read.
  $('#why').onclick = () => { $('#inputs').textContent = group().explain('percent_done').inputs.join(', '); };
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const see = () => ({ percent: text('#percent'), stored: text('#stored'), version: text('#version') });
  await until(() => text('#percent') === '50%', 'the first draw');
  const first = see();
  click('#tick-t2');
  await until(() => text('#percent') === '100%', 'the percentage after the tick');
  const ticked = see();
  click('#tick-t1');
  await until(() => text('#percent') === '50%', 'the percentage after the untick');
  const unticked = see();
  click('#why');
  const inputs = text('#inputs');
  const same = [first, ticked, unticked].every((s) => s.stored === '{"name":"Garden","todos":["t1","t2"]}' && s.version === first.version);
  return { ok: same && inputs === 'group#g1.doc_db, todo#t1.doc_db, todo#t2.doc_db', first, ticked, unticked, inputs };
}
