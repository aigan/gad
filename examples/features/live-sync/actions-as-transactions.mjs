// Actions are transactions. One action changes three docs here: two todos and the list. Nothing
// is committed until it returns, the tab gets all three changes as one tx before the result, and
// an action that is refused commits nothing, whatever it did before it was refused.
import { Doc } from '../../../gad/doc.mjs';
import { Refusal } from '../../../gad/hub.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { tap, line } from './wire.mjs';

class Todo extends Doc { static kind = 'todo'; }
class List extends Doc { static kind = 'list'; static relations = { todos: { kind: 'todo', many: true } }; }

// The source's actions. `this` is the doc the action was called on; `tx` collects the changes.
const actions = { list: {
  archive_done(_, tx) {
    const done = this.data.todos.map((key) => tx.get({ kind: 'todo', key })).filter((todo) => todo.data.done && !todo.data.archived);
    for (const todo of done) tx.set(todo, { archived: true });
    tx.set(this, { archived: this.data.archived + done.length });
    return done.length;
  },
  remove_all(_, tx) {
    for (const key of this.data.todos) tx.remove({ kind: 'todo', key });
    throw new Refusal('denied', 'this list is kept');       // after three removals: none of them happens
  },
} };

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div class="row"><button id="archive">Archive the done todos</button> <button id="remove">Remove every todo (refused)</button></div>
    <div id="view"><ul></ul><p>archived so far: <output id="archived"></output></p></div>
    <p class="muted">draws: <output id="draws">0</output> · the action answered: <output id="answer">–</output></p>`;
  const world = make_world({ kinds: [Todo, List], actions, docs: [
    { kind: 'list', key: 'main', data: { todos: ['t1', 't2', 't3'], archived: 0 } },
    { kind: 'todo', key: 't1', data: { name: 'Milk', done: true } },
    { kind: 'todo', key: 't2', data: { name: 'Bread', done: false } },
    { kind: 'todo', key: 't3', data: { name: 'Eggs', done: true } },
  ] });
  const ann = tap(world.tab('ann', { start: false }), (dir, msg) => log(line(dir, msg)));
  const list = () => ann.store.doc('list', 'main');

  // One draw reads the list and all its todos, so it shows how many states the page saw.
  const view = stage.querySelector('#view');
  let draws = 0;
  const handle = track(view, () => {
    const [data, todos] = need(list().data, list().todos);
    view.querySelector('ul').replaceChildren(...todos.map((todo) => Object.assign(document.createElement('li'),
      { textContent: `${todo.data.done ? '☑' : '☐'} ${todo.data.name}${todo.data.archived ? ' (archived)' : ''}` })));
    stage.querySelector('#archived').textContent = data.archived;
    stage.querySelector('#draws').textContent = ++draws;
  });

  // doc.action resolves with what the action returned, or rejects with a plain {class, why}.
  const run = (name) => () => list().action(name, {}, { queue: true }).then(
    (result) => { stage.querySelector('#answer').textContent = `returned ${result}`; },
    (error) => { stage.querySelector('#answer').textContent = `refused, ${error.class}: ${error.why}`; });
  stage.querySelector('#archive').onclick = run('archive_done');
  stage.querySelector('#remove').onclick = run('remove_all');

  return () => { handle.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until, sleep, lines }) {
  await until(() => texts('li').length === 3, 'the list drawn');
  const before = { draws: text('#draws'), sent: lines().length };
  click('#archive');
  await until(() => text('#answer') === 'returned 2', 'the action answered');
  await sleep(50);
  const wire = lines().slice(before.sent);
  const archived = { rows: texts('li').join(' | '), count: text('#archived'), draws: text('#draws') };
  click('#remove');
  await until(() => text('#answer') === 'refused, denied: this list is kept', 'the refusal');
  await sleep(50);
  const refused = lines().slice(before.sent + wire.length);
  const ok = wire.join('\n') === ['→ method list/main archive_done (req ann.1)', '← ack', '← tx demo 2: todo/t1, todo/t3, list/main', '← result'].join('\n')
    && archived.rows === '☑ Milk (archived) | ☐ Bread | ☑ Eggs (archived)' && archived.count === '2' && Number(archived.draws) === Number(before.draws) + 1
    && refused.join('\n') === ['→ method list/main remove_all (req ann.2)', '← ack', '← result error denied: this list is kept'].join('\n')
    && texts('li').length === 3 && text('#draws') === archived.draws;
  return { ok, before, wire, archived, refused, rows: texts('li'), draws: text('#draws') };
}
