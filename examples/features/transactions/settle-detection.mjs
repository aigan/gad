// Knowing when everything has settled. until(pred) resolves when a predicate over reactive data
// holds, and checks it only when what it read changes; settled() resolves once every queued draw
// has run.
import { until as until_true } from '../../../gad/engine.mjs';
import { Doc } from '../../../gad/doc.mjs';
import { track, need, settled } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <p class="item value"></p>
    <div class="row"><button class="wait">Wait until it is done</button><button class="tick">The source ticks it</button></div>
    <div class="row"><button class="rename">Rename it, then await settled()</button></div>`;
  const world = make_world({ kinds: [Item], docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk', done: false } }] });
  const { store } = world.tab('ann');
  const item = () => store.doc('item', 'i1');
  const host = stage.querySelector('.item');
  const view = track(host, () => {
    const [data] = need(item().data);
    host.textContent = `${data.done ? '☑' : '☐'} ${data.name}`;
  });

  stage.querySelector('.wait').onclick = async () => {
    log('until: waiting');
    const t0 = performance.now();
    // The predicate is checked again each time the doc it read changes, and at no other time.
    await until_true(() => item().data?.done);
    log(`until: resolved after ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  };
  stage.querySelector('.tick').onclick = () => world.source.commit([{ kind: 'item', key: 'i1', patch: { done: true } }]);

  stage.querySelector('.rename').onclick = async () => {
    await item().action('set', { name: item().data.name === 'Milk' ? 'Oat milk' : 'Milk' }, { queue: true });
    await settled();   // the draws the change queued have run: the page can be read
    log(`settled: the row reads "${host.textContent}"`);
  };

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep, lines }) {
  await until(() => text('.item') === '☐ Milk', 'the item drawn');
  click('.wait');
  await sleep(200);
  const waiting = lines().join(' | ');
  click('.tick');
  await until(() => lines().length === 2, 'until resolved');
  const resolved = { line: lines()[1], row: text('.item') };
  click('.rename');
  await until(() => lines().length === 3, 'the settled line');
  const ok = waiting === 'until: waiting' && resolved.line.startsWith('until: resolved after ') && resolved.row === '☑ Milk'
    && lines()[2] === 'settled: the row reads "☑ Oat milk"';
  return { ok, waiting, resolved, lines: lines() };
}
