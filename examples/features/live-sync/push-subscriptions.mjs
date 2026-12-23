// Push-only subscriptions. A tab subscribes a doc when a draw first reads it, and from then on
// the hub pushes each change as one tx. However many draws read the doc, one sub is on the wire,
// and one unsub follows the last draw to go.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { tap, line } from './wire.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage, { log }) {
  const panel = (name) => `<section class="tab" id="${name}"><h4>${name}</h4>
    <ul class="views"></ul>
    <p class="muted">sent sub: <output class="sub">0</output> · sent unsub: <output class="unsub">0</output>
      · received tx: <output class="tx">0</output></p></section>`;
  stage.innerHTML = `
    <div class="row"><input aria-label="New name" value="Oat milk"> <button id="rename">Ann renames it</button></div>
    <div class="row"><button id="open">Bo opens another view</button> <button id="close">Bo closes a view</button></div>
    <div class="tabs">${panel('ann')}${panel('bo')}</div>`;
  // `max_idle: 0` releases immediately when the last view closes so the demo shows the `unsub`.
  const world = make_world({ kinds: [Item], store: { max_idle: 0 }, docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk' } }] });

  // Each tab counts the sub, unsub and tx messages on its own wire.
  const tab = (name) => tap(world.tab(name, { start: false }), (dir, msg) => {
    const count = stage.querySelector(`#${name} .${msg.type}`);
    if (count) count.textContent = Number(count.textContent) + 1;
    log(name, line(dir, msg));
  });
  const ann = tab('ann');
  const bo = tab('bo');

  // A view is one tracked draw of the item. Reading the doc is all it does: nothing subscribes by hand.
  const views = { ann: [], bo: [] };
  const open = (from) => {
    const li = stage.querySelector(`#${from.name} .views`).appendChild(document.createElement('li'));
    views[from.name].push(track(li, () => { li.textContent = need(from.store.doc('item', 'i1').data)[0].name; }));
  };
  const close = (from) => { const view = views[from.name].pop(); view?.disconnect(); view?.host.remove(); };
  open(ann);
  open(bo);

  stage.querySelector('#open').onclick = () => open(bo);
  stage.querySelector('#close').onclick = () => close(bo);
  // The action runs at the source; the hub then pushes the change to every tab that subscribes the item.
  stage.querySelector('#rename').onclick = () => ann.store.doc('item', 'i1').action('set', { name: stage.querySelector('input').value }, { queue: true });

  return () => { for (const view of [...views.ann, ...views.bo]) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, texts, until, sleep }) {
  const bo = () => `${texts('#bo .views li').join('|')} sub ${text('#bo .sub')} unsub ${text('#bo .unsub')} tx ${text('#bo .tx')}`;
  const seen = [];
  const step = async (want, what) => { await until(() => bo() === want, what); await sleep(100); seen.push(bo()); return bo() === want; };
  let ok = await step('Milk sub 1 unsub 0 tx 1', 'bo drew the item from one sub');
  click('#open');
  ok = await step('Milk|Milk sub 1 unsub 0 tx 1', 'a second view and no second sub') && ok;
  click('#rename');
  ok = await step('Oat milk|Oat milk sub 1 unsub 0 tx 2', 'the rename pushed to bo as one tx') && ok;
  click('#close');
  ok = await step('Oat milk sub 1 unsub 0 tx 2', 'one view closed, still subscribed') && ok;
  click('#close');
  ok = await step(' sub 1 unsub 1 tx 2', 'the last view closed, one unsub') && ok;
  type('input', 'Soy milk');
  click('#rename');
  await until(() => text('#ann .views li') === 'Soy milk', 'ann drew the second rename');
  ok = await step(' sub 1 unsub 1 tx 2', 'nothing pushed to a tab that unsubscribed') && ok;
  return { ok, seen, ann: `${text('#ann .views li')} tx ${text('#ann .tx')}` };
}
