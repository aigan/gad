// A reload with and without the cache. The hub takes 250 ms a message. "Reload" makes what a
// new page load makes: a new store, a new link and a new Cache on the same IndexedDB database;
// the source and the hub stay, as a server does. The filter is view state, kept in a local doc.
import { Doc } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { Cache } from '../../../gad/cache.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
class View extends Doc { static kind = 'view'; }
const DB = 'gad-features-reload-restores-data';
const wipe = () => new Promise((done) => { const req = indexedDB.deleteDatabase(DB); req.onsuccess = req.onerror = req.onblocked = done; });

export default async function demo(stage) {
  stage.innerHTML = `
    <p class="muted">page load <output id="load">0</output> · restored from the cache: <output id="restored"></output></p>
    <p class="muted">the todos were first drawn <strong id="first">…</strong></p>
    <label><input type="checkbox" id="open-only"> Open only</label>
    <ul id="todos"></ul>
    <div class="row"><button id="tick-milk">Ann ticks Milk</button><button id="reload-page">Reload the page</button>
      <button id="clear">Clear the cache and reload</button></div>`;
  const $ = (id) => stage.querySelector(`#${id}`);
  await wipe(); // each run of the demo starts as a first visit
  const world = make_world({ kinds: [Todo, View], docs: [
    { kind: 'todo', key: 't1', data: { name: 'Milk', done: false } }, { kind: 'todo', key: 't2', data: { name: 'Bread', done: false } }] });
  world.slow(250);
  let page = null;
  let loads = 0;
  let stopped = false;

  async function load({ clear = false } = {}) {
    // Leaving the old page: a real one flushes its cache when it is hidden; here we ask for it.
    if (page) { await page.cache.flush(); page.view.disconnect(); page.cache.close(); page.tab.link.stop(); }
    if (clear) await wipe();
    const tab = world.tab(`load ${++loads}`, { actor: 'user:ann', start: false });
    // The order that matters: open, restore, attach, and only then start the link.
    const cache = await Cache.open({ store: tab.store, build: 'b1', user: 'user:ann', name: DB });
    const { restored } = await cache.restore(tab.link);
    if (stopped) return cache.close(); // Reset was pressed while this load waited
    cache.attach(tab.link);
    // View state starts over on every load: nothing reads it from the URL or keeps it.
    const filter = tab.store.local('view', 'filter', { open_only: false });
    $('open-only').checked = false;
    $('open-only').onchange = (event) => tab.store.apply(filter, { data: { open_only: event.target.checked } });
    $('load').textContent = loads;
    $('restored').textContent = restored.join(' ') || 'nothing';
    $('first').textContent = '…';
    const view = track($('todos'), () => {
      const todos = ['t1', 't2'].map((key) => tab.store.doc('todo', key).data).filter((data) => data && !(filter.data.open_only && data.done));
      $('todos').replaceChildren(...todos.map((data) => Object.assign(document.createElement('li'), { textContent: `${data.done ? '☑' : '☐'} ${data.name}` })));
      // store.net.link turns 'up' when the hub has answered the link's hello.
      if (todos.length && $('first').textContent === '…') $('first').textContent = tab.store.net.link === 'up' ? 'after the hub answered' : 'before the hub answered';
    });
    tab.link.start();
    page = { tab, cache, view };
  }
  await load();
  $('tick-milk').onclick = () => page.tab.store.doc('todo', 't1').action('set', { done: true }, { queue: true });
  $('reload-page').onclick = () => load();
  $('clear').onclick = () => load({ clear: true });

  return () => { stopped = true; page.view.disconnect(); page.cache.close(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const list = () => texts('#todos li').join(', ');
  const saw = () => ({ restored: text('#restored'), first: text('#first'), list: list(), open_only: stage.querySelector('#open-only').checked });
  await until(() => list() === '☐ Milk, ☐ Bread', 'the first visit drawn', 8000);
  const first = saw();
  click('#tick-milk');
  await until(() => list() === '☑ Milk, ☐ Bread', 'the tick confirmed', 8000);
  click('#open-only');
  await until(() => list() === '☐ Bread', 'the filter applied');
  click('#reload-page');
  await until(() => text('#load') === '2' && text('#first') !== '…', 'the second load drawn', 8000);
  const reloaded = saw();
  click('#clear');
  await until(() => text('#load') === '3' && text('#first') !== '…', 'the third load drawn', 8000);
  const cleared = saw();
  const ok = first.restored === 'nothing' && first.first === 'after the hub answered'
    && reloaded.restored === 'todo/t1 todo/t2' && reloaded.first === 'before the hub answered' && reloaded.list === '☑ Milk, ☐ Bread' && !reloaded.open_only
    && cleared.restored === 'nothing' && cleared.first === 'after the hub answered' && cleared.list === '☑ Milk, ☐ Bread';
  return { ok, first, reloaded, cleared };
}
