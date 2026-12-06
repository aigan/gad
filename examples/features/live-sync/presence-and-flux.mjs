// Presence and flux. Bo's tab says which doc it is viewing and which field it is about to change.
// The source publishes both as fields of the doc, `viewers` and `flux`, and they reach ann with
// the doc's changes. Ann's sub names a kind and a key and nothing else.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { tap } from './wire.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage) {
  stage.innerHTML = `<div class="tabs">
    <section class="tab" id="ann"><h4>ann</h4>
      <div class="view"><p class="value name"></p>
        <p>viewers: <span class="viewers"></span></p>
        <p>in flux: <span class="flux editing"></span></p></div>
      <p class="muted">ann's sub, as sent: <output class="sub"></output></p></section>
    <section class="tab" id="bo"><h4>bo</h4>
      <label class="row"><input type="checkbox" id="viewing"> Bo is viewing the item</label>
      <div class="row"><input id="name" aria-label="Name, as bo types it" value="Milk"></div>
      <p class="muted">Typing says bo is about to change the name; leaving the field takes it back.</p></section>
  </div>`;
  const world = make_world({ kinds: [Item], docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk' } }] });
  const ann = tap(world.tab('ann', { start: false }), (dir, msg) => {
    if (msg.type === 'sub') stage.querySelector('#ann .sub').textContent = JSON.stringify(msg);
  });
  const bo = world.tab('bo');

  // Ann reads the two fields from the doc. track marks the host data-gad-state="flux" by itself.
  const view = stage.querySelector('#ann .view');
  const handle = track(view, () => {
    const item = ann.store.doc('item', 'i1');
    const [data] = need(item.data);
    view.querySelector('.name').textContent = data.name;
    view.querySelector('.viewers').textContent = Array.isArray(item.viewers) ? item.viewers.join(', ') : 'nobody';   // {} when nobody views
    view.querySelector('.editing').textContent = Object.entries(item.flux).map(([field, { by, value }]) => `${field}, by ${by}: ${value}`).join('; ') || 'nothing';
  });

  // Bo's tab says what bo does, through its link. It changes no data and draws nothing.
  const item = bo.store.peek('item', 'i1');
  stage.querySelector('#viewing').onchange = (event) => (event.target.checked ? bo.link.viewed(item) : bo.link.leaving(item));
  const field = stage.querySelector('#name');
  field.oninput = () => bo.link.flux(item, 'name', field.value);
  field.onblur = () => bo.link.unflux(item, 'name');

  return () => { handle.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, until }) {
  const state = () => stage.querySelector('#ann .view').dataset.gadState ?? '';
  const ann = () => `${text('#ann .name')} · viewers ${text('#ann .viewers')} · flux ${text('#ann .editing')} · state ${state()}`;
  const steps = [];
  const step = async (want) => { await until(() => ann() === want, want); steps.push(ann()); };
  await step('Milk · viewers nobody · flux nothing · state ');
  click('#viewing');
  await step('Milk · viewers user:bo · flux nothing · state ');
  type('#name', 'Oat');
  await step('Milk · viewers user:bo · flux name, by user:bo: Oat · state flux');
  stage.querySelector('#name').dispatchEvent(new Event('blur'));
  await step('Milk · viewers user:bo · flux nothing · state ');
  click('#viewing');
  await step('Milk · viewers nobody · flux nothing · state ');
  const sub = text('#ann .sub');
  return { ok: sub === '{"type":"sub","id":1,"kind":"item","key":"i1"}', sub, steps };
}
