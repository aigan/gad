// Presence: who has a doc open (doc.viewers) and which field someone is about to change
// (doc.flux). A tab says so through its link; the hub tells every other tab that reads the doc.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = `<div class="tabs">
    <section class="tab" id="ann"><h4>ann</h4>
      <p class="value name"></p>
      <p class="muted">open in: <output class="open"></output></p>
      <p class="flux editing"></p>
      <p class="muted">doc.viewers = <output class="viewers"></output><br>doc.flux = <output class="fluxes"></output></p></section>
    <section class="tab" id="bo"><h4>bo</h4>
      <p class="muted name"></p>
      <label><input type="checkbox" id="open"> Bo has the todo open</label>
      <div class="row"><input id="field" aria-label="Bo's new name for the todo" placeholder="type a new name">
        <button id="stop">Bo stops editing</button></div></section>
  </div>`;
  const $ = (selector) => stage.querySelector(selector);
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk' } }] });
  const ann = world.tab('ann');
  const bo = world.tab('bo');
  const todo = (tab) => tab.store.doc('todo', 't1');

  // Ann's tab draws both facts, once as a sentence and once as the raw values.
  const view = track($('#ann'), () => {
    const doc = todo(ann);
    const [data] = need(doc.data);
    $('#ann .name').textContent = data.name;
    const viewers = Array.isArray(doc.viewers) ? doc.viewers : [];   // an empty object when nobody views
    $('#ann .open').textContent = viewers.join(', ') || 'nobody';
    const edit = doc.flux.name;                                       // {by, value}, or undefined
    $('#ann .editing').textContent = edit ? `${edit.by} is about to change the name to "${edit.value}"` : '';
    $('#ann .viewers').textContent = JSON.stringify(doc.viewers);
    $('#ann .fluxes').textContent = JSON.stringify(doc.flux);
  });
  const bo_view = track($('#bo .name'), (line) => { line.textContent = `bo sees: ${need(todo(bo).data)[0].name}`; });

  // Bo's side. Each call is one message to the hub; none of them changes the todo's data.
  $('#open').onchange = () => { if ($('#open').checked) bo.link.viewed(todo(bo)); else bo.link.leaving(todo(bo)); };
  $('#field').oninput = () => bo.link.flux(todo(bo), 'name', $('#field').value);
  $('#stop').onclick = () => { $('#field').value = ''; bo.link.unflux(todo(bo), 'name'); };

  return () => { view.disconnect(); bo_view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, until }) {
  const see = () => ['.name', '.open', '.editing', '.viewers', '.fluxes'].map((part) => text(`#ann ${part}`)).join(' | ');
  const state = () => stage.querySelector('#ann').dataset.gadState ?? 'none';
  const wait = (want) => until(() => see() === want, want);
  await wait('Buy milk | nobody |  | {} | {}');
  await until(() => text('#bo .name') === 'bo sees: Buy milk', 'bo reading the todo');
  click('#open');
  await wait('Buy milk | user:bo |  | ["user:bo"] | {}');
  type('#field', 'Buy oat milk');
  await wait('Buy milk | user:bo | user:bo is about to change the name to "Buy oat milk" | ["user:bo"] | {"name":{"by":"user:bo","value":"Buy oat milk"}}');
  const during = await until(() => state() === 'flux' && state(), 'the flux rung on ann\'s host');
  click('#stop');
  await wait('Buy milk | user:bo |  | ["user:bo"] | {}');
  click('#open');
  await wait('Buy milk | nobody |  | {} | {}');
  return { ok: true, during, after: state() };
}
