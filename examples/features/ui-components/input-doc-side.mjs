// The doc side of an input, bound by hand. A doc keeps three versions: doc_db is what the source
// confirmed, doc_new is the copy the form edits, doc_old is the version a change replaced.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><input id="name" aria-label="Name of the todo">
      <button id="save">Save</button><button id="cancel">Cancel</button></div>
    <table id="doc">
      <tr><th>doc_db</th><td id="db"></td><td class="muted">confirmed by the source; doc.data</td></tr>
      <tr><th>doc_new</th><td id="new"></td><td class="muted">staged here, never shown as data</td></tr>
      <tr><th>doc_old</th><td id="old"></td><td class="muted">the version a change replaced</td></tr>
      <tr><th>state</th><td id="state"></td><td class="muted">doc.shown_state</td></tr>
    </table>
    <div class="row"><button id="bo">Bo renames it</button><button id="ack">Acknowledge</button></div>`;
  const $ = (id) => stage.querySelector(id);
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk' } }] });
  const { store } = world.tab('ann');
  const todo = () => store.doc('todo', 't1');

  // The draw reads the three versions and the state. Each is undefined when the doc has none.
  const view = track($('#doc'), () => {
    const [data] = need(todo().data);
    const staged = todo().doc_new;
    $('#db').textContent = data.name;
    $('#new').textContent = staged?.name ?? '';
    $('#old').textContent = todo().doc_old?.name ?? '';
    $('#state').textContent = todo().shown_state;
    $('#save').disabled = $('#cancel').disabled = !staged;
    $('#ack').disabled = todo().acknowledged;
    const shown = (staged ?? data).name;          // the input shows the staged text while there is one
    if ($('#name').value !== shown) $('#name').value = shown;
  });

  // An input writes with stage(); save() sends what is staged as the action `set`.
  $('#name').oninput = () => todo().stage({ name: $('#name').value });
  $('#save').onclick = () => todo().save();
  $('#cancel').onclick = () => todo().unstage();
  // Another actor's change, committed at the source. To this tab it is a surprise.
  $('#bo').onclick = () => world.source.commit([{ kind: 'todo', key: 't1', patch: { name: 'Buy bread' }, by: 'user:bo' }]);
  $('#ack').onclick = () => todo().acknowledge();
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, until }) {
  const cells = () => ({ db: text('#db'), new: text('#new'), old: text('#old'), state: text('#state'), input: stage.querySelector('#name').value });
  await until(() => text('#db') === 'Buy milk', 'the todo drawn');
  type('#name', 'Buy oat milk');
  await until(() => text('#new') === 'Buy oat milk', 'the staged name');
  const staged = cells();
  click('#cancel');
  await until(() => text('#new') === '', 'the staged name dropped');
  const cancelled = cells();
  type('#name', 'Buy oat milk');
  await until(() => text('#new') === 'Buy oat milk', 'the name staged again');
  click('#save');
  await until(() => text('#db') === 'Buy oat milk' && text('#new') === '' && text('#state') === 'normal', 'the save confirmed');
  const saved = cells();
  click('#bo');
  await until(() => text('#db') === 'Buy bread', "bo's rename");
  const surprised = cells();
  click('#ack');
  await until(() => text('#state') === 'normal', 'the acknowledgement');
  const ok = staged.db === 'Buy milk' && staged.new === 'Buy oat milk' && staged.old === '' && staged.state === 'normal'
    && cancelled.new === '' && cancelled.input === 'Buy milk'
    && saved.db === 'Buy oat milk' && saved.old === 'Buy milk' && saved.input === 'Buy oat milk'
    && surprised.db === 'Buy bread' && surprised.old === 'Buy oat milk' && surprised.state === 'changed' && surprised.input === 'Buy bread'
    && cells().state === 'normal' && cells().old === 'Buy oat milk';
  return { ok, staged, cancelled, saved, surprised, acknowledged: cells() };
}
