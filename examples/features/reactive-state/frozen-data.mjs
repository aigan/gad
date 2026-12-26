// Doc data is plain JSON, frozen all the way down. A view cannot change it in place; a change is
// a new version, applied to the doc.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { track } from '../../../gad/track.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="todo"></p>
    <p class="muted">Object.isFrozen(data): <output id="frozen"></output> · of data.tags: <output id="deep"></output></p>
    <div class="row"><button id="assign">Run todo.data.name = 'Hacked'</button>
      <button id="push">Run todo.data.tags.push('x')</button>
      <button id="apply">Apply a patch instead</button></div>
    <p>Result: <output id="result">nothing run yet</output></p>`;
  const store = new Store().register(Todo);
  const todo = store.local('todo', 't1', { name: 'Buy milk', tags: ['shop'] });

  const host = stage.querySelector('#todo');
  const view = track(host, () => {
    host.textContent = `${todo.data.name} [${todo.data.tags.join(', ')}]`;
    stage.querySelector('#frozen').textContent = Object.isFrozen(todo.data);
    stage.querySelector('#deep').textContent = Object.isFrozen(todo.data.tags);
  });

  // A module is strict code, so writing to a frozen object throws instead of failing silently.
  const attempt = (write) => () => {
    let result = 'no error';
    try { write(); } catch (error) { result = `${error.name}: ${error.message}`; }
    stage.querySelector('#result').textContent = result;
  };
  stage.querySelector('#assign').onclick = attempt(() => { todo.data.name = 'Hacked'; });
  stage.querySelector('#push').onclick = attempt(() => { todo.data.tags.push('x'); });
  stage.querySelector('#apply').onclick = attempt(() => store.apply(todo, { patch: { name: 'Buy oat milk' } }));

  return () => view.disconnect();
}

export async function check(stage, { click, text, until }) {
  const frozen = `${text('#frozen')} ${text('#deep')}`;
  click('#assign');
  const assigned = text('#result');
  click('#push');
  const pushed = text('#result');
  const kept = text('#todo');
  click('#apply');
  await until(() => text('#todo') === 'Buy oat milk [shop]', 'the patch drawn');
  const ok = frozen === 'true true' && assigned.startsWith('TypeError') && pushed.startsWith('TypeError')
    && kept === 'Buy milk [shop]' && text('#result') === 'no error';
  return { ok, frozen, assigned, pushed, kept };
}
