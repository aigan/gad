// Step 5: two tabs on one hub. A tab is a store with a link of its own. Each tab's link
// subscribes the docs that tab's draws read, and the hub sends a change only to the tabs
// that subscribed the changed doc.
import { Doc } from '../../gad/doc.mjs';
import { track, need } from '../../gad/track.mjs';
import { make_world } from '../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }

// A view is one tracked draw of one item, read from one tab's store. It counts its draws.
function view(tab, key, host) {
  let draws = 0;
  return track(host, () => {
    const [data] = need(tab.store.doc('item', key).data);
    host.querySelector('.value').textContent = `${data.done ? '☑' : '☐'} ${data.name}`;
    host.querySelector('output').textContent = ++draws;
  });
}
const VIEW = '<span class="value"></span> <span class="muted">draws: <output>0</output></span>';

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row">
      <button id="milk">The source renames Milk</button>
      <button id="bread">The source renames Bread</button>
      <button id="open">Bo opens a view of Bread</button>
    </div>
    <div class="tabs">
      <section class="tab" id="ann"><h4>ann</h4><p class="i1">${VIEW}</p><p class="muted">subscribed: <output class="subs"></output></p></section>
      <section class="tab" id="bo"><h4>bo</h4><p class="i1">${VIEW}</p><p class="i2" hidden>${VIEW}</p><p class="muted">subscribed: <output class="subs"></output></p></section>
    </div>`;
  // `max_idle: 0` disables the default idle subscription cache so closing Bread shows immediate release.
  const world = make_world({ kinds: [Item], store: { max_idle: 0 }, docs: [
    { kind: 'item', key: 'i1', data: { name: 'Milk', done: false } },
    { kind: 'item', key: 'i2', data: { name: 'Bread', done: false } },
  ] });

  // Two tabs: world.tab makes a new Store and a new Link to the same hub. Nothing joins the
  // two stores but the hub.
  const ann = world.tab('ann');
  const bo = world.tab('bo');
  const views = [view(ann, 'i1', stage.querySelector('#ann .i1')), view(bo, 'i1', stage.querySelector('#bo .i1'))];

  // A second view in bo's tab reads another item. Opening it subscribes i2 for bo alone;
  // closing it stops the draw, and bo's store gives the subscription up.
  const bread = stage.querySelector('#bo .i2');
  let bread_view = null;
  stage.querySelector('#open').onclick = (event) => {
    if (bread_view) bread_view.disconnect();
    bread_view = bread_view ? null : view(bo, 'i2', bread);
    bread.hidden = !bread_view;
    event.target.textContent = bread_view ? 'Bo closes the view of Bread' : 'Bo opens a view of Bread';
  };

  // The source changes its own docs. It knows nothing of tabs or views.
  const rename = (key, a, b) => () => {
    const name = world.source.view('item', key).data.name === a ? b : a;
    world.source.commit([{ kind: 'item', key, patch: { name } }]);
  };
  stage.querySelector('#milk').onclick = rename('i1', 'Milk', 'Oat milk');
  stage.querySelector('#bread').onclick = rename('i2', 'Bread', 'Rye bread');

  // What the hub holds as subscribed on each tab's connection. It is the hub's plain record,
  // not a doc, so a timer shows it.
  const timer = setInterval(() => {
    for (const tab of [ann, bo]) {
      const subs = [...tab.conns.at(-1).subs].sort();
      stage.querySelector(`#${tab.name} .subs`).textContent = subs.join(', ') || 'nothing';
    }
  }, 50);

  return () => {
    clearInterval(timer);
    bread_view?.disconnect();
    for (const v of views) v.disconnect();
    world.stop();
  };
}

export async function check(stage, { click, text, until, sleep }) {
  const seen = () => ({ ann: `${text('#ann .i1 .value')} ${text('#ann .i1 output')}`, bo: `${text('#bo .i1 .value')} ${text('#bo .i1 output')}`,
    bread: `${text('#bo .i2 .value')} ${text('#bo .i2 output')}`, ann_subs: text('#ann .subs'), bo_subs: text('#bo .subs'),
    bread_shown: !stage.querySelector('#bo .i2').hidden });
  const is = (want) => () => Object.entries(want).every(([k, v]) => seen()[k] === v);
  const steps = [];
  const step = async (label, want) => { await until(is(want), label); await sleep(120); steps.push({ label, ok: is(want)(), saw: seen() }); };

  await step('both tabs draw Milk', { ann: '☐ Milk 1', bo: '☐ Milk 1', ann_subs: 'item/i1', bo_subs: 'item/i1', bread_shown: false });
  click('The source renames Milk');
  await step('both tabs follow the rename, one draw each', { ann: '☐ Oat milk 2', bo: '☐ Oat milk 2' });
  click('The source renames Bread');
  await step('nobody reads Bread, so nothing draws', { ann: '☐ Oat milk 2', bo: '☐ Oat milk 2', ann_subs: 'item/i1', bo_subs: 'item/i1' });
  click('Bo opens a view of Bread');
  await step('bo alone subscribes Bread', { bread_shown: true, bread: '☐ Rye bread 1', ann_subs: 'item/i1', bo_subs: 'item/i1, item/i2', ann: '☐ Oat milk 2', bo: '☐ Oat milk 2' });
  click('The source renames Bread');
  await step('only the view of Bread draws', { bread: '☐ Bread 2', ann: '☐ Oat milk 2', bo: '☐ Oat milk 2' });
  click('The source renames Milk');
  await step('the view of Bread does not draw for Milk', { bread: '☐ Bread 2', ann: '☐ Milk 3', bo: '☐ Milk 3' });
  click('Bo closes the view of Bread');
  await step('closing the view gives the subscription up', { bread_shown: false, bo_subs: 'item/i1', ann_subs: 'item/i1', ann: '☐ Milk 3', bo: '☐ Milk 3' });
  return { ok: steps.every((s) => s.ok), steps };
}
