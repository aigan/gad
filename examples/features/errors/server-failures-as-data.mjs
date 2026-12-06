// Server failures come back as data. The tab's transport is wrapped so that every message from
// the hub that carries an error is copied to the page, beside what the tab's code then sees.
import { Doc } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { Refusal } from '../../../gad/hub.mjs';
import { make_world } from '../../lib/world.mjs';
import { in_memory } from '../../lib/in-memory.mjs';

class Todo extends Doc { static kind = 'todo'; }
class Pane extends Doc { static kind = 'pane'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row">
      <button id="refused">Refused action</button>
      <button id="buggy">Buggy action</button>
      <button id="missing">Read a todo that does not exist</button>
    </div>
    <p class="value" id="todo"></p>
    <p class="muted">from the hub</p><ul id="wire"></ul>
    <p class="muted">in the tab</p><ul id="tab"></ul>`;
  const say = (list, line) => stage.querySelector(list).append(Object.assign(document.createElement('li'), { textContent: line }));
  const world = make_world({
    kinds: [Todo, Pane],
    docs: [{ kind: 'todo', key: 't1', data: { name: 'Milk' } }],
    actions: { todo: {
      take() { throw new Refusal('denied', 'not yours'); },   // the action refuses, and says why
      count() { return this.data.items.length; },             // a bug: there is no `items`
    } },
  });

  // The transport a tab would get, with one tap on what the hub sends.
  const wire = in_memory(world.hub, { actor: 'user:ann' });
  const transport = (handlers) => wire.transport({ ...handlers, on_message(msg) {
    if (msg.error) say('#wire', `${msg.type} ${JSON.stringify(msg.error)}`);
    handlers.on_message(msg);
  } });
  const { store } = world.tab('ann', { transport });
  const pane = store.local('pane', 'page', { ghost: false });

  // A host draws the todo, so it is held and may be acted on; the ghost is read once asked for.
  let told = false;
  const view = track(stage.querySelector('#tab'), () => {
    stage.querySelector('#todo').textContent = store.doc('todo', 't1').data?.name ?? '';
    const ghost = pane.data.ghost ? store.doc('todo', 'ghost') : null;
    void ghost?.data;
    if (ghost?.error && !told) { told = true; say('#tab', `doc.error is ${ghost.error.class}: ${ghost.error.why}; state ${ghost.state}`); }
  });

  const act = (name) => store.doc('todo', 't1').action(name).catch((error) => say('#tab', `${name} rejected with ${error.class}: ${error.why}`));
  stage.querySelector('#refused').onclick = () => act('take');
  stage.querySelector('#buggy').onclick = () => act('count');
  stage.querySelector('#missing').onclick = () => store.apply(pane, { patch: { ghost: true } });

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  await until(() => text('#todo') === 'Milk', 'the todo read');
  for (const [button, n] of [['#refused', 1], ['#buggy', 2], ['#missing', 3]]) {
    click(button);
    await until(() => texts('#wire li').length === n && texts('#tab li').length === n, `answer ${n} on the wire and in the tab`);
  }
  const wire = texts('#wire li');
  const tab = texts('#tab li');
  const ok = wire[0] === 'result {"class":"denied","why":"not yours"}' && tab[0] === 'take rejected with denied: not yours'
    && wire[1].startsWith('result {"class":"internal","why":') && tab[1].startsWith('count rejected with internal: ')
    && wire[2] === 'nosub {"class":"not_found","why":"no todo ghost"}' && tab[2] === 'doc.error is not_found: no todo ghost; state missing';
  return { ok, wire, tab };
}
