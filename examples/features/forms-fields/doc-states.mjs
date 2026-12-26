// A doc's state. No line below sets it: each button changes a fact (a job, a lock, a flux mark,
// another actor's change, a removal) and doc.state follows.
import { Doc, STATES } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default function demo(stage) {
  stage.innerHTML = `
    <div id="row" class="quiet"><p><span id="name"></span> is <output class="value" id="state"></output></p></div>
    <p class="muted">first that holds: ${STATES.join(', ')}</p>
    <p class="row"><button id="act">Ann saves (the source takes 0.7 s)</button> <button id="delete">Ann deletes it (0.7 s)</button></p>
    <p class="row"><button id="rename">Bo renames it</button> <button id="ack">Ann acknowledges</button></p>
    <p class="row"><button id="flux">Bo starts typing</button> <button id="unflux">Bo stops</button></p>
    <p class="row"><button id="lock">The source locks it</button> <button id="unlock">The source unlocks it</button></p>
    <p class="row"><button id="other">Read a key the source does not have</button> <button id="back">Read t1 again</button></p>`;
  const $ = (selector) => stage.querySelector(selector);
  const world = make_world({
    kinds: [Todo],
    docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk' } }],
    actions: { todo: {
      async touch(_, tx) { await wait(700); tx.set(this, { touched: true }); },
      async delete(_, tx) { await wait(700); tx.remove(this); },     // the name makes its job a delete job
    } },
  });
  const ann = world.tab('ann');
  const { source } = world;
  let key = 't1';
  const todo = () => ann.store.doc('todo', key);

  // The draw reads the state like any other value. A deleted doc has no data; doc_old keeps the last.
  const view = track($('#row'), () => {
    $('#name').textContent = `todo#${key} "${(todo().data ?? todo().doc_old)?.name ?? ''}"`;
    $('#state').textContent = todo().state;
  });

  $('#act').onclick = () => todo().action('touch', {}, { queue: true }).catch(() => {});        // a job: updating
  $('#delete').onclick = () => todo().action('delete').catch(() => {});                        // deleting, then deleted
  // The source plays bo: a change by another actor, and bo's flux mark as his link would send it.
  $('#rename').onclick = () => source.commit([{ kind: 'todo', key: 't1', patch: { name: 'Buy oat milk' }, by: 'user:bo' }]);
  $('#ack').onclick = () => todo().acknowledge();
  const typing = (value) => { source.flux('todo', 't1', 'name', { value, actor: 'user:bo' }); source.commit_pending(); };
  $('#flux').onclick = () => typing('Buy oa');
  $('#unflux').onclick = () => typing(undefined);
  $('#lock').onclick = () => source.commit([{ kind: 'todo', key: 't1', lock: { why: 'being audited' } }]);
  $('#unlock').onclick = () => source.commit([{ kind: 'todo', key: 't1', lock: null }]);
  const read = (k) => { key = k; view.request_update(); };
  $('#other').onclick = () => read('nope');
  $('#back').onclick = () => read('t1');
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const seen = [];
  const step = async (button, state) => {
    if (button) click(button);
    await until(() => text('#state') === state, `${state} after ${button ?? 'the first read'}`);
    seen.push(state);
  };
  await step(null, 'normal');
  await step('#rename', 'changed');
  await step('#flux', 'flux');          // flux comes before changed in the order
  await step('#lock', 'locked');        // and locked before flux
  await step('#unlock', 'flux');
  await step('#unflux', 'changed');
  await step('#ack', 'normal');
  await step('#act', 'updating');
  await step(null, 'normal');
  await step('#other', 'missing');
  await step('#back', 'normal');
  await step('#delete', 'deleting');
  await step(null, 'deleted');
  return { ok: seen.length === 13 && text('#name') === 'todo#t1 "Buy oat milk"', seen, name: text('#name') };
}
