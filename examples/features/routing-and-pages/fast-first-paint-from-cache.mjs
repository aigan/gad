// What a doc drawn from the cache is until the hub confirms it: cached, shown as updating, and
// refusing actions. "Reload" makes a new store, link and Cache on the same IndexedDB database,
// and the hub then takes one second a message, so there is time to press Tick.
import { Doc, can_act, fresh } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { Cache } from '../../../gad/cache.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
const DB = 'gad-features-fast-first-paint';

export default async function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="todo">…</p>
    <p class="muted">cached: <output id="cached"></output> · fresh: <output id="fresh"></output> · state: <output id="state"></output></p>
    <p class="muted">may act: <output id="act"></output></p>
    <div class="row"><button id="tick">Ann ticks it</button><button id="reload">Reload the page, slow hub</button></div>
    <p class="muted">the tick: <output id="answer">not tried</output></p>`;
  const $ = (id) => stage.querySelector(`#${id}`);
  await new Promise((done) => { const req = indexedDB.deleteDatabase(DB); req.onsuccess = req.onerror = req.onblocked = done; });
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Milk', done: false } }] });
  let page = null;
  let loads = 0;
  let stopped = false;

  async function load() {
    if (page) { await page.cache.flush(); page.view.disconnect(); page.cache.close(); page.tab.link.stop(); }
    // A link takes a method not acknowledged within a second for a dead connection. This demo's
    // hub is slower than that after the reload, so its link is told to wait longer.
    const tab = world.tab(`load ${++loads}`, { actor: 'user:ann', start: false, ack_min_ms: 5000 });
    const cache = await Cache.open({ store: tab.store, build: 'b1', user: tab.actor, name: DB });
    await cache.restore(tab.link); // the valid entries become cached docs, before the link starts
    if (stopped) return cache.close(); // Reset was pressed while this load waited
    cache.attach(tab.link);
    const view = track($('todo'), () => {
      const todo = tab.store.doc('todo', 't1');
      $('todo').textContent = todo.data ? `${todo.data.done ? '☑' : '☐'} ${todo.data.name}` : '…';
      $('cached').textContent = todo.cached;
      $('fresh').textContent = fresh(todo); // live, not cached, with data
      $('state').textContent = todo.state;
      $('act').textContent = can_act(todo) || 'yes';
    });
    tab.link.start();
    page = { tab, cache, view };
  }
  await load();
  // The button is never disabled here, so that the refusal itself can be seen.
  $('tick').onclick = () => page.tab.store.doc('todo', 't1').action('set', { done: true })
    .then(() => 'done', (refusal) => `refused: ${refusal.reason ?? refusal.why}`)
    .then((answer) => { $('answer').textContent = answer; });
  $('reload').onclick = () => { world.slow(1000); return load(); };

  return () => { stopped = true; page.view.disconnect(); page.cache.close(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const saw = () => ({ todo: text('#todo'), cached: text('#cached'), fresh: text('#fresh'), state: text('#state'), act: text('#act') });
  await until(() => text('#fresh') === 'true', 'the first visit confirmed');
  const first = saw();
  click('#reload');
  const t0 = performance.now();
  await until(() => text('#cached') === 'true', 'the reload drawn from the cache');
  const cached = saw();
  click('#tick');
  await until(() => text('#answer') !== 'not tried', 'the answer to the tick');
  const refused = text('#answer');
  await until(() => text('#fresh') === 'true', 'the hub confirming the cached doc', 8000);
  const confirmed = { ...saw(), after_ms: Math.round(performance.now() - t0) };
  click('#tick');
  await until(() => text('#answer') === 'done' && text('#todo') === '☑ Milk', 'the tick after the confirmation', 8000);
  const ok = first.cached === 'false' && first.act === 'yes'
    && cached.todo === '☐ Milk' && cached.cached === 'true' && cached.fresh === 'false' && cached.state === 'updating'
    && cached.act === 'it is drawn from memory and not yet confirmed' && refused === `refused: ${cached.act}`
    && confirmed.after_ms >= 2000 && confirmed.todo === '☐ Milk' && confirmed.cached === 'false' && confirmed.state === 'normal' && confirmed.act === 'yes';
  return { ok, first, cached, refused, confirmed };
}
