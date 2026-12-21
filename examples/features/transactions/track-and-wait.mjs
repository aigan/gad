// Draw only with data. A draw that lacks data throws WAIT (need() does that for it): what was
// drawn stays, and the draw runs again when the data arrives. Nothing half-loaded is shown.
import { world as reactive } from '../../../gad/engine.mjs';
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
const ITEMS = { i1: 'Milk', i2: 'Bread', i3: 'Eggs' };

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row">${Object.entries(ITEMS).map(([key, name]) => `<button data-key="${key}">Show ${name}</button>`).join('')}</div>
    <p class="detail value">nothing yet</p>
    <p class="muted">finished draws: <output class="draws">0</output></p>
    <p>A second host: <output class="eggs">…</output> <button class="other">The source raises the price of Eggs</button></p>`;
  const world = make_world({
    kinds: [Item],
    docs: Object.entries(ITEMS).map(([key, name], i) => ({ kind: 'item', key, data: { name, price: 10 + i } })),
  });
  world.slow(700);   // 0.7 s each way: an answer takes 1.4 s
  const { store } = world.tab('ann');

  // Which item the detail shows: page state, kept in a reactive object so the draw follows it.
  const picked = reactive.observable({ key: 'i1' });
  for (const button of stage.querySelectorAll('[data-key]')) button.onclick = () => { picked.key = button.dataset.key; };

  let draws = 0;
  const view = track(stage.querySelector('.detail'), (host) => {
    const [data] = need(store.doc('item', picked.key).data);   // throws WAIT while this item is not here
    host.textContent = `${data.name}, ${data.price} kr`;
    stage.querySelector('.draws').textContent = ++draws;
  });

  // Another host reads Eggs. Its changes arrive in this tab and leave the detail's draw alone.
  const eggs_view = track(stage.querySelector('.eggs'), (host) => { host.textContent = `Eggs, ${need(store.doc('item', 'i3').data)[0].price} kr`; });
  stage.querySelector('.other').onclick = () => {
    const eggs = world.source.view('item', 'i3').data;
    world.source.commit([{ kind: 'item', key: 'i3', patch: { price: eggs.price + 1 } }]);
  };

  return () => { view.disconnect(); eggs_view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep }) {
  const host = stage.querySelector('.detail');
  const see = () => ({ text: text('.detail'), state: host.dataset.gadState ?? '', busy: host.getAttribute('aria-busy'), draws: text('.draws') });
  const first = see();
  // Every state the host is given, with what it showed then: seen even when the machine is busy.
  const states = [];
  new MutationObserver(() => states.push(`${see().state}, busy ${see().busy}: ${see().text}`)).observe(host, { attributes: true, attributeFilter: ['data-gad-state'] });
  await until(() => see().text === 'Milk, 10 kr', 'Milk drawn', 8000);
  click('Show Bread');
  await sleep(300);
  const waiting = see();                       // Milk still, marked initiating: the delay has not passed
  const arrived = await until(() => see().text === 'Bread, 11 kr' && !see().state && see(), 'Bread drawn whole', 8000);
  const loading = states.includes('loading, busy true: Milk, 10 kr');   // marked loading while Milk was still shown
  click('.other');
  await until(() => text('.eggs') === 'Eggs, 13 kr', 'the second host drawing the new price', 8000);
  const after_other = see();
  const ok = first.text === 'nothing yet' && first.draws === '0' && waiting.text === 'Milk, 10 kr' && waiting.state === 'initiating' && waiting.busy === null
    && loading && arrived.draws === '2' && after_other.draws === '2';
  return { ok, first, waiting, states, arrived, after_other };
}
