// The central claim, in two tabs: a draw runs again when a doc it read changes, in every tab
// that drew that doc, and in no other. Ann's tab draws the milk. Bo's tab draws the milk and
// the bread. One source owns both docs; a hub sends each change to the tabs that read the doc.
import { Doc } from '../../gad/doc.mjs';
import { track, need } from '../../gad/track.mjs';
import { make_world } from '../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div class="tabs">
      <section class="tab"><h4>ann</h4>
        <p class="value" id="ann"></p>
        <p class="muted">reads milk · draws: <output id="ann-draws">0</output></p>
        <button id="tick">Ann ticks the milk</button>
      </section>
      <section class="tab"><h4>bo</h4>
        <p class="value" id="bo"></p>
        <p class="muted">reads milk and bread · draws: <output id="bo-draws">0</output></p>
        <button id="rename">Bo renames the bread</button>
      </section>
    </div>`;
  const world = make_world({ kinds: [Item], docs: [
    { kind: 'item', key: 'milk', data: { name: 'Milk', done: false } },
    { kind: 'item', key: 'bread', data: { name: 'Bread', done: false } },
  ] });
  const ann = world.tab('ann');
  const bo = world.tab('bo');
  const line = (item) => `${item.done ? '☑' : '☐'} ${item.name}`;

  // Each tab has its own store. A draw asks its store for the docs it shows; that is all it
  // takes to subscribe them at the hub. need() waits until the data has arrived.
  const draws = { ann: 0, bo: 0 };
  const views = [
    track(stage.querySelector('#ann'), (host) => {
      const [milk] = need(ann.store.doc('item', 'milk').data);
      host.textContent = line(milk);
      stage.querySelector('#ann-draws').textContent = ++draws.ann;
    }),
    track(stage.querySelector('#bo'), (host) => {
      const [milk, bread] = need(bo.store.doc('item', 'milk').data, bo.store.doc('item', 'bread').data);
      host.textContent = `${line(milk)} · ${line(bread)}`;
      stage.querySelector('#bo-draws').textContent = ++draws.bo;
    }),
  ];

  // A change is an action on a doc, sent to the source that owns it. No tab changes its own copy.
  const refused = (error) => log('refused:', error.why ?? error.message);
  stage.querySelector('#tick').onclick = () => {
    const milk = ann.store.doc('item', 'milk');
    milk.action('set', { done: !milk.data.done }, { queue: true }).catch(refused);
  };
  stage.querySelector('#rename').onclick = () => {
    const bread = bo.store.doc('item', 'bread');
    bread.action('set', { name: bread.data.name === 'Bread' ? 'Rye bread' : 'Bread' }, { queue: true }).catch(refused);
  };

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep, lines }) {
  const draws = () => `${text('#ann-draws')}/${text('#bo-draws')}`;
  await until(() => text('#ann') === '☐ Milk' && text('#bo') === '☐ Milk · ☐ Bread', 'both tabs drawn');
  const first = draws();
  click('#tick');
  await until(() => text('#ann') === '☑ Milk' && text('#bo') === '☑ Milk · ☐ Bread', 'the tick in both tabs');
  const ticked = draws();
  click('#rename');
  await until(() => text('#bo') === '☑ Milk · ☐ Rye bread', 'the rename in bo\'s tab');
  await sleep(100); // long enough for a draw in ann's tab that must not come
  const renamed = draws();
  const ok = first === '1/1' && ticked === '2/2' && renamed === '2/3' && text('#ann') === '☑ Milk' && lines().length === 0;
  return { ok, first, ticked, renamed, log: lines() };
}
