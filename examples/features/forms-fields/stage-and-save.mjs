// Stage and save: typing fills a working copy (doc.doc_new) that is never shown as the doc's
// data. doc.save() sends it and returns a promise; a refused save keeps the copy for a retry.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div id="doc">
      <p>shown data: <output class="value" id="shown"></output></p>
      <p>staged copy: <output id="staged"></output></p>
    </div>
    <p class="row"><input id="name" aria-label="Name of the todo" placeholder="Type a new name">
      <button id="save">Save</button></p>
    <p class="row"><label><input type="checkbox" id="refuse"> The source refuses saves</label>
      <label><input type="checkbox" id="slow"> Slow hub: 1 s</label></p>
    <p class="muted">saves pending <output id="pending">0</output>, resolved <output id="resolved">0</output>,
      rejected <output id="rejected">0</output> <output id="why"></output></p>`;
  const $ = (selector) => stage.querySelector(selector);
  const world = make_world({
    kinds: [Todo],
    docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk' } }],
    authorize: { todo: () => ($('#refuse').checked ? 'not today' : true) },   // the source's side of the tick box
    // A link takes a hub that does not acknowledge an action within a second for dead and connects
    // again. The slow hub here needs that second, so its tab gives it three.
    link: { ack_min_ms: 3000 },
  });
  const ann = world.tab('ann');
  const todo = () => ann.store.doc('todo', 't1');

  // The draw reads both versions: data is what the source has, doc_new what this tab staged.
  const view = track($('#doc'), () => {
    const [data] = need(todo().data);
    $('#shown').textContent = data.name;
    $('#staged').textContent = todo().doc_new ? todo().doc_new.name : '(nothing)';
  });

  $('#name').oninput = () => todo().stage({ name: $('#name').value });
  $('#slow').onchange = () => world.slow($('#slow').checked ? 500 : 0);   // each way: 1 s for a save and its answer

  // save() sends the staged copy as the action `set` and always queues behind an earlier save.
  const count = (id, by) => { $(id).textContent = Number($(id).textContent) + by; };
  $('#save').onclick = () => {
    count('#pending', 1);
    todo().save().then(
      () => { count('#resolved', 1); $('#why').textContent = ''; },
      (error) => { count('#rejected', 1); $('#why').textContent = `(${error.why ?? error.message})`; },
    ).finally(() => count('#pending', -1));
  };
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, until }) {
  const see = () => ({ shown: text('#shown'), staged: text('#staged'), pending: text('#pending'), resolved: text('#resolved'), rejected: text('#rejected'), why: text('#why') });
  await until(() => text('#shown') === 'Buy milk', 'the todo drawn');
  type('#name', 'Buy oat milk');
  await until(() => text('#staged') === 'Buy oat milk', 'the staged copy drawn');
  const typed = see();                                   // staged only
  stage.querySelector('#refuse').click();
  click('#save');
  const sent = see();                                    // pending, nothing shown yet
  await until(() => text('#rejected') === '1', 'the refusal');
  const refused = see();                                 // the staged copy is kept
  stage.querySelector('#refuse').click();
  click('#save');
  await until(() => text('#resolved') === '1', 'the retry answered');
  const saved = see();
  // Two saves in a row on a slow hub: the second waits for the first, so neither is refused as stale.
  stage.querySelector('#slow').click();
  type('#name', 'Buy soy milk'); click('#save');
  type('#name', 'Buy rice milk'); click('#save');
  const both = see();                                    // the first is not answered yet
  await until(() => text('#pending') === '0', 'both saves settled', 10000);
  const twice = see();
  const ok = typed.shown === 'Buy milk' && typed.staged === 'Buy oat milk' && sent.pending === '1' && sent.shown === 'Buy milk' && sent.staged === 'Buy oat milk'
    && refused.shown === 'Buy milk' && refused.staged === 'Buy oat milk' && refused.why === '(not today)'
    && saved.shown === 'Buy oat milk' && saved.staged === '(nothing)' && saved.why === ''
    && both.pending === '2' && both.shown === 'Buy oat milk'
    && twice.shown === 'Buy rice milk' && twice.staged === '(nothing)' && twice.resolved === '3' && twice.rejected === '1';
  return { ok, typed, sent, refused, saved, both, twice };
}
