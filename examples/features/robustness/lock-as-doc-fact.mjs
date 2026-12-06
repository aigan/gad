// Whether a doc takes an action is read from facts, and can_act() gives the reason as text.
// Three locks: one the source sets on the doc, one the kind derives from the data, and one the
// page sets on its whole store. The first two make the doc's state `locked`; the page lock
// leaves every doc as it is and stops the actions all the same.
import { Doc, can_act } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc {
  static kind = 'todo';
  get kind_lock() { return this.data?.archived ? 'archived todos are read-only' : ''; }
}

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="lock">The source locks the todo</button><button id="unlock">The source unlocks it</button>
      <button id="archive">The source archives it</button><button id="restore">The source restores it</button>
      <button id="page">Lock the page: Maintenance</button><button id="unpage">Unlock the page</button></div>
    <section class="tab" id="row"><h4>ann</h4>
      <p><span class="value" id="name"></span> <button id="rename">Rename</button></p>
      <p class="muted">can_act: "<output id="gate"></output>" · state: <output id="state"></output></p></section>`;
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Sow carrots', archived: false } }] });
  const { store } = world.tab('ann');
  const commit = (change) => world.source.commit([{ kind: 'todo', key: 't1', ...change }]);
  const on = (id, fn) => { stage.querySelector(id).onclick = fn; };
  on('#lock', () => commit({ lock: { why: 'the list is being closed' } }));
  on('#unlock', () => commit({ lock: null }));
  on('#archive', () => commit({ patch: { archived: true } }));
  on('#restore', () => commit({ patch: { archived: false } }));
  on('#page', () => store.page_lock('Maintenance'));
  on('#unpage', () => store.page_lock(null));
  on('#rename', () => store.doc('todo', 't1').action('set', { name: 'Sow beans' }));

  const row = stage.querySelector('#row');
  const view = track(row, () => {
    const todo = store.doc('todo', 't1');
    const [data] = need(todo.data);
    const reason = can_act(todo);                     // read in the draw, so the button follows it
    stage.querySelector('#name').textContent = data.name;
    Object.assign(stage.querySelector('#rename'), { disabled: Boolean(reason), title: reason });
    stage.querySelector('#gate').textContent = reason;
    stage.querySelector('#state').textContent = todo.state;
  });
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const rename = stage.querySelector('#rename');
  const now = () => `${text('#gate')}|${text('#state')}|${stage.querySelector('#row').dataset.gadState ?? ''}|${rename.disabled}|${rename.title}`;
  const step = async (button, gate) => { click(button); await until(() => text('#gate') === gate && text('#state') !== '', `can_act "${gate}"`); return now(); };
  await until(() => text('#name') === 'Sow carrots', 'the todo drawn');
  const saw = { open: now() };
  saw.locked = await step('#lock', 'the list is being closed');
  saw.unlocked = await step('#unlock', '');
  saw.archived = await step('#archive', 'archived todos are read-only');
  saw.restored = await step('#restore', '');
  saw.page = await step('#page', 'Maintenance');
  saw.unpage = await step('#unpage', '');
  click('#rename');
  await until(() => text('#name') === 'Sow beans', 'the rename, once nothing locks it');
  const open = '|normal||false|';
  const ok = saw.open === open && saw.locked === 'the list is being closed|locked|locked|true|the list is being closed' && saw.unlocked === open
    && saw.archived === 'archived todos are read-only|locked|locked|true|archived todos are read-only' && saw.restored === open
    && saw.page === 'Maintenance|normal||true|Maintenance' && saw.unpage === open;
  return { ok, ...saw };
}
