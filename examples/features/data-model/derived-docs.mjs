// A derived doc. Kind `tally` has a computed `data`, so no source owns a tally: the page works
// it out from the list it is named after, and it is read and drawn like any other doc.
import { Doc, can_act } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
class List extends Doc { static kind = 'list'; static relations = { todos: { kind: 'todo', many: true } }; }
class Tally extends Doc {
  static kind = 'tally';
  static computed = {
    data() {                                              // tally#main is computed from list#main
      const todos = this.store.doc('list', this.key).todos;
      return todos && { done: todos.filter((todo) => todo.data.done).length, of: todos.length };
    },
  };
}

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="tally"></p>
    <p class="muted">tally#main: derived kind <output id="derived"></output>, subscribed <output id="sub"></output>,
      can_act says "<output id="gate"></output>"</p>
    <ul id="todos"></ul>
    <p class="row"><button id="act">Try an action on the tally</button></p>
    <p class="error" id="refused"></p>`;
  const world = make_world({ kinds: [Todo, List, Tally], docs: [
    { kind: 'list', key: 'main', data: { todos: ['t1', 't2', 't3'] } },
    { kind: 'todo', key: 't1', data: { name: 'Sow beans', done: true } },
    { kind: 'todo', key: 't2', data: { name: 'Mend the fence', done: false } },
    { kind: 'todo', key: 't3', data: { name: 'Order compost', done: false } },
  ] });
  const { store } = world.tab('ann');

  // This draw reads the tally and nothing else.
  const views = [track(stage.querySelector('#tally'), (host) => {
    const tally = store.doc('tally', 'main');
    const [data] = need(tally.data);
    host.textContent = `${data.done} of ${data.of} done`;
    stage.querySelector('#derived').textContent = Tally.derived;
    stage.querySelector('#sub').textContent = tally.subscribed;
    stage.querySelector('#gate').textContent = can_act(tally);
  }), track(stage.querySelector('#todos'), (host) => {
    const [todos] = need(store.doc('list', 'main').todos);
    host.replaceChildren(...todos.map((todo) => {
      const li = document.createElement('li');
      li.innerHTML = '<label><input type="checkbox"> </label>';
      li.querySelector('label').append(todo.data.name);
      Object.assign(li.querySelector('input'), { checked: todo.data.done, onchange: () => todo.action('set', { done: !todo.data.done }, { queue: true }) });
      return li;
    }));
  })];

  stage.querySelector('#act').onclick = () => store.doc('tally', 'main').action('set', { done: 3 })
    .catch((error) => { stage.querySelector('#refused').textContent = error.message; });
  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  await until(() => text('#tally') === '1 of 3 done', 'the first tally');
  const facts = [text('#derived'), text('#sub'), text('#gate')];
  click('#todos li:nth-child(2) input');
  await until(() => text('#tally') === '2 of 3 done', 'the tally following a todo');
  click('#act');
  const refused = await until(() => text('#refused'), 'the refusal');
  const ok = facts.join('|') === 'true|false|it has no source' && refused === 'tally#main: a derived doc has no source and refuses action set' && text('#tally') === '2 of 3 done';
  return { ok, facts, refused };
}
