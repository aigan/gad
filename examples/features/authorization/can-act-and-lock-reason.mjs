// can_act(doc) gives '' or the reason an action may not run now, and it is reactive: the two
// buttons of the row read it in the draw. It knows the page's lock, the doc's lock and a
// delete on its way. It does not know the source's handler, which refuses bo's rename.
import { Doc, can_act } from '../../../gad/doc.mjs';
import { need, track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="lock">The source locks it</button><button id="unlock">The source unlocks it</button>
      <button id="page">Lock the page</button><button id="unpage">Unlock the page</button>
      <button id="finish" disabled>The source finishes the delete</button></div>
    <section class="tab" id="row"><h4>bo</h4>
      <p><span class="value" id="todo"></span> <button id="rename">Rename</button> <button id="delete">Delete</button></p>
      <p class="muted">can_act: "<output id="gate"></output>" · lock_reason: "<output id="reason"></output>"</p>
      <p class="error" id="error" aria-live="polite"></p>
    </section>`;
  const finish = stage.querySelector('#finish');
  const world = make_world({
    kinds: [Todo],
    docs: [{ kind: 'todo', key: 't1', data: { name: 'Sow carrots' } }],
    // This delete waits until the button above ends it, so the job stays long enough to see.
    // The button is enabled only while the source holds a delete to end.
    actions: { todo: { delete() {
      return new Promise((resolve) => {
        finish.disabled = false;
        finish.onclick = () => { finish.disabled = true; resolve(); };
      });
    } } },
    authorize: { todo: ({ name }) => name === 'delete' || 'bo may not rename' },
  });
  const { store } = world.tab('bo');
  const todo = () => store.doc('todo', 't1');
  const on = (id, fn) => { stage.querySelector(id).onclick = fn; };
  on('#lock', () => world.source.commit([{ kind: 'todo', key: 't1', lock: { why: 'the list is being closed' } }]));
  on('#unlock', () => world.source.commit([{ kind: 'todo', key: 't1', lock: null }]));
  on('#page', () => store.page_lock('the page is moving to another view'));
  on('#unpage', () => store.page_lock(null));
  const refused = (refusal) => { stage.querySelector('#error').textContent = `${refusal.class}: ${refusal.why}`; };
  on('#rename', () => todo().action('set', { name: 'Sow beans' }).catch(refused));
  on('#delete', () => todo().action('delete').catch(refused));   // the name `delete` makes it a delete job

  const view = track(stage.querySelector('#row'), () => {
    const [data] = need(todo().data);
    stage.querySelector('#todo').textContent = data.name;
    const reason = can_act(todo());                   // read in the draw, so the buttons follow it
    for (const id of ['#rename', '#delete']) Object.assign(stage.querySelector(id), { disabled: Boolean(reason), title: reason });
    stage.querySelector('#gate').textContent = reason;
    stage.querySelector('#reason').textContent = todo().lock_reason;
  });
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const buttons = [stage.querySelector('#rename'), stage.querySelector('#delete')];
  // Both buttons must agree: `true` or `false` for disabled, and the one tooltip they share.
  const same = (values) => (new Set(values).size === 1 ? values[0] : `differ: ${values.join(' / ')}`);
  const now = () => [text('#gate'), text('#reason'), same(buttons.map((b) => b.disabled)), same(buttons.map((b) => b.title))].join('|');
  const step = async (button, gate) => { click(button); await until(() => text('#gate') === gate, `can_act "${gate}"`); return now(); };
  await until(() => text('#todo') === 'Sow carrots', 'the todo drawn');
  const saw = { open: now() };
  saw.locked = await step('#lock', 'the list is being closed');
  saw.unlocked = await step('#unlock', '');
  saw.page = await step('#page', 'the page is moving to another view');
  saw.unpage = await step('#unpage', '');
  saw.deleting = await step('#delete', 'it is being deleted');
  await until(() => !stage.querySelector('#finish').disabled, 'the source holding the delete');
  saw.finished = await step('#finish', '');
  click('#rename');
  saw.denied = await until(() => text('#error'), 'the rename refused');
  saw.after = now();
  const ok = saw.open === '||false|' && saw.locked === 'the list is being closed|the list is being closed|true|the list is being closed'
    && saw.unlocked === '||false|' && saw.page === 'the page is moving to another view||true|the page is moving to another view'
    && saw.unpage === '||false|' && saw.deleting === 'it is being deleted||true|it is being deleted' && saw.finished === '||false|'
    && saw.denied === 'denied: bo may not rename' && saw.after === '||false|' && text('#todo') === 'Sow carrots';
  return { ok, ...saw };
}
