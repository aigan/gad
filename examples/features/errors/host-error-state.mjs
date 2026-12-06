// A host marks itself. track writes data-gad-state="error" on a host whose draw threw or that
// drew a doc in error. The draws below set no attribute and no colour; the stylesheet does the rest.
import { Doc } from '../../../gad/doc.mjs';
import { configure, need, track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class Pane extends Doc { static kind = 'pane'; }   // page state: what box 2 draws, and whether its draw is broken

export default function demo(stage) {
  // A draw that throws is reported. The page has one reporter; this one hands the error to the host's demo.
  configure({ report: (error, handle) => handle.host.dispatchEvent(new CustomEvent('gad-report', { bubbles: true, detail: { error, handle } })) });
  stage.innerHTML = `
    <div class="tabs">
      <section class="tab"><h4>box 1</h4><p class="value" id="one"></p></section>
      <section class="tab"><h4>box 2</h4><p class="value" id="two"></p></section>
    </div>
    <div class="row">
      <button id="missing">Point box 2 at an item that does not exist</button>
      <button id="throw">Break box 2's draw</button>
      <button id="mend">Mend box 2</button>
    </div>`;
  const world = make_world({ kinds: [Item, Pane], docs: [
    { kind: 'item', key: 'i1', data: { name: 'Milk' } },
    { kind: 'item', key: 'i2', data: { name: 'Bread' } },
  ] });
  const { store } = world.tab('ann');
  const pane = store.local('pane', 'page', { key: 'i2', broken: false });

  const one = stage.querySelector('#one');
  const two = stage.querySelector('#two');
  const views = [
    track(one, () => { one.textContent = need(store.doc('item', 'i1').data)[0].name; }),
    track(two, () => {
      if (pane.data.broken) throw new Error('box 2 cannot draw');
      // A missing item has no data: need() waits, what was drawn stays, and the doc is in error.
      two.textContent = need(store.doc('item', pane.data.key).data)[0].name;
    }),
  ];

  const set = (patch) => store.apply(pane, { patch });
  stage.querySelector('#missing').onclick = () => set({ key: 'nope', broken: false });
  stage.querySelector('#throw').onclick = () => set({ key: 'i2', broken: true });
  stage.querySelector('#mend').onclick = () => set({ key: 'i2', broken: false });

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const state = (id) => stage.querySelector(id).dataset.gadState ?? '';
  const shown = () => `one "${text('#one')}" [${state('#one')}] two "${text('#two')}" [${state('#two')}]`;
  await until(() => text('#one') === 'Milk' && text('#two') === 'Bread', 'both boxes');
  const saw = { first: shown() };
  click('#missing');
  await until(() => state('#two') === 'error', 'box 2 in error for the missing item');
  saw.missing = shown();
  click('#mend');
  await until(() => state('#two') === '', 'box 2 mended');
  saw.mended = shown();
  click('#throw');
  await until(() => state('#two') === 'error', 'box 2 in error for the throw');
  saw.thrown = shown();
  click('#mend');
  await until(() => state('#two') === '', 'box 2 mended again');
  saw.last = shown();
  const good = 'one "Milk" [] two "Bread" []';
  const bad = 'one "Milk" [] two "Bread" [error]';
  return { ok: saw.first === good && saw.missing === bad && saw.mended === good && saw.thrown === bad && saw.last === good, ...saw };
}
