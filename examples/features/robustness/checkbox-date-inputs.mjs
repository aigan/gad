// The checkbox Gad has today is the browser's own. Its `change` event runs the doc's `set`
// action, and the draw sets `checked` from the doc, so the box shows what the source holds:
// in this tab and in the other.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = `<div class="tabs">${['ann', 'bo'].map((name) => `
    <section class="tab" id="${name}"><h4>${name}</h4><label><input type="checkbox"> <span class="value"></span></label></section>`).join('')}</div>
    <p class="muted">set actions run at the source: <output id="runs">0</output></p>`;
  const world = make_world({
    kinds: [Todo],
    docs: [{ kind: 'todo', key: 't1', data: { name: 'Sow carrots', done: false } }],
    // The handler is asked before every action; here it only counts them.
    authorize: { todo: () => { stage.querySelector('#runs').textContent = Number(stage.querySelector('#runs').textContent) + 1; return true; } },
  });

  const views = ['ann', 'bo'].map((name) => {
    const { store } = world.tab(name);
    const host = stage.querySelector(`#${name}`);
    const box = host.querySelector('input');
    box.onchange = () => store.doc('todo', 't1').action('set', { done: box.checked });
    return track(host, () => {
      const [data] = need(store.doc('todo', 't1').data);
      box.checked = data.done;
      host.querySelector('.value').textContent = data.name;
    });
  });
  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const box = (name) => stage.querySelector(`#${name} input`);
  const now = () => `ann ${box('ann').checked}, bo ${box('bo').checked}, runs ${text('#runs')}`;
  await until(() => text('#bo .value') === 'Sow carrots' && text('#ann .value') === 'Sow carrots', 'both tabs');
  const saw = { first: now() };
  click(box('ann'));
  await until(() => box('bo').checked, "ann's tick in bo's tab");
  saw.ticked = now();
  click(box('bo'));
  await until(() => !box('ann').checked, "bo's untick in ann's tab");
  saw.unticked = now();
  const ok = saw.first === 'ann false, bo false, runs 0' && saw.ticked === 'ann true, bo true, runs 1' && saw.unticked === 'ann false, bo false, runs 2';
  return { ok, ...saw };
}
