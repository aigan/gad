// "Bo is editing the name" is a fact on the doc. Bo's tab says so through its link, the source
// publishes it as the doc's `flux` field, and ann's draw reads it like any other field. track
// marks ann's host data-gad-state="flux" while the field holds anything.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="start">Bo starts editing the name</button><button id="stop">Bo stops</button></div>
    <section class="tab" id="ann"><h4>ann</h4><p class="value" id="name"></p>
      <p class="muted">todo.flux: <output id="flux"></output> · todo.state: <output id="state"></output></p></section>`;
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Sow carrots' } }] });
  const ann = world.tab('ann');
  const bo = world.tab('bo');

  const host = stage.querySelector('#ann');
  const view = track(host, () => {
    const todo = ann.store.doc('todo', 't1');
    const [data] = need(todo.data);
    stage.querySelector('#name').textContent = data.name;
    stage.querySelector('#flux').textContent = Object.entries(todo.flux).map(([field, { by, value }]) => `${field} by ${by}: "${value}"`).join('; ') || 'nothing';
    stage.querySelector('#state').textContent = todo.state;
  });

  // Bo's tab holds the todo without drawing it. Flux changes no data and stops no action.
  const todo = bo.store.peek('todo', 't1');
  bo.link.sub(todo);
  stage.querySelector('#start').onclick = () => bo.link.flux(todo, { field: 'name', value: 'Sow b' });
  stage.querySelector('#stop').onclick = () => bo.link.unflux(todo, 'name');
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const now = () => `${text('#name')} | ${text('#flux')} | ${text('#state')} | marked "${stage.querySelector('#ann').dataset.gadState ?? ''}"`;
  await until(() => text('#name') === 'Sow carrots', 'the todo drawn');
  const saw = { first: now() };
  click('#start');
  await until(() => text('#state') === 'flux' && stage.querySelector('#ann').dataset.gadState === 'flux', 'the flux drawn');
  saw.editing = now();
  click('#stop');
  await until(() => text('#state') === 'normal' && !stage.querySelector('#ann').dataset.gadState, 'the flux gone');
  saw.stopped = now();
  const ok = saw.first === 'Sow carrots | nothing | normal | marked ""' && saw.editing === 'Sow carrots | name by user:bo: "Sow b" | flux | marked "flux"' && saw.stopped === saw.first;
  return { ok, ...saw };
}
