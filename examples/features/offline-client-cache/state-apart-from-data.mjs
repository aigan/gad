// State and data are kept apart. The filter is a local doc: the page's state. The todos come
// through the link: data. The cache hears only the link, so IndexedDB holds the todos and never
// the filter. "Reload" makes a new store, link and Cache on the same database.
import { Doc } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { Cache } from '../../../gad/cache.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
class View extends Doc { static kind = 'view'; }
const DB = 'gad-guide-state-apart';
const KEYS = ['t1', 't2'];

export default async function demo(stage) {
  stage.innerHTML = `
    <p><label>Filter <input id="filter"></label> <span class="muted">local doc: <output id="state"></output></span></p>
    <ul id="rows"></ul>
    <p class="muted">in IndexedDB: <output id="stored"></output></p>
    <p class="muted">restored at this load: <output id="restored"></output></p>
    <div class="row"><button id="reload">Reload the page</button></div>`;
  const $ = (id) => stage.querySelector(`#${id}`);
  await new Promise((done) => { const req = indexedDB.deleteDatabase(DB); req.onsuccess = req.onerror = req.onblocked = done; });
  const world = make_world({ kinds: [Todo, View], docs: [
    { kind: 'todo', key: 't1', data: { name: 'Buy milk' } }, { kind: 'todo', key: 't2', data: { name: 'Call Bo' } }] });
  let page = null;
  let loads = 0;
  let loading = false;

  // Leaving a page: its draws, its link and its database connection end.
  const leave = () => { page.view.disconnect(); page.tab.link.stop(); page.cache.close(); page.cache = null; };

  async function load() {
    if (loading) return; // a second press while one reload is under way
    loading = true;
    if (page) leave();
    const tab = world.tab(`load${++loads}`, { actor: 'user:ann', start: false });
    const cache = await Cache.open({ store: tab.store, build: 'b1', user: 'user:ann', name: DB });
    const { restored } = await cache.restore(tab.link);
    cache.attach(tab.link);
    // The page's state starts over with the page: a new local doc, empty.
    const filter = tab.store.local('view', 'filter', { text: '' });
    $('filter').value = '';
    $('restored').textContent = restored.join(' ') || 'nothing';
    const view = track($('rows'), () => {
      $('state').textContent = JSON.stringify(filter.data);
      const names = KEYS.map((key) => tab.store.doc('todo', key).data?.name ?? '…');
      $('rows').replaceChildren(...names.filter((name) => name.includes(filter.data.text)).map((name) => Object.assign(document.createElement('li'), { textContent: name })));
    });
    page = { tab, cache, view };
    loading = false;
    // Evidence: write what the cache has to write at once, then list what the database holds.
    const show_stored = async () => {
      await cache.flush();
      if (page.cache !== cache) return; // this page is left; its database is closed
      cache.db.transaction('docs').objectStore('docs').getAllKeys().onsuccess = (e) => { $('stored').textContent = e.target.result.join(' '); };
    };
    // Listed anew each time the link confirms a doc, and each time the filter changes.
    const mark = tab.link.on_doc;
    tab.link.on_doc = (doc, actor) => { mark(doc, actor); show_stored(); };
    $('filter').oninput = (e) => { tab.store.apply(filter, { data: { text: e.target.value } }); show_stored(); };
    tab.link.start();
  }

  await load();
  $('reload').onclick = () => load();
  return leave;
}

// What the database holds, read by the check itself on a connection of its own.
const stored_keys = () => new Promise((done) => {
  const open = indexedDB.open(DB);
  open.onsuccess = () => {
    const db = open.result;
    db.transaction('docs').objectStore('docs').getAllKeys().onsuccess = (e) => { db.close(); done(e.target.result.join(' ')); };
  };
});

export async function check(stage, { click, type, text, texts, until, sleep }) {
  await until(() => text('#stored') === 'todo/t1 todo/t2', 'both todos written to IndexedDB');
  const first = text('#restored');
  type('#filter', 'milk');
  await until(() => texts('#rows li').join() === 'Buy milk', 'the filter applied');
  await sleep(400); // longer than the cache waits before it writes (FLUSH_MS), had it anything to write
  const filtered = { state: text('#state'), stored: text('#stored'), in_db: await stored_keys() };
  click('#reload');
  await until(() => text('#restored') === 'todo/t1 todo/t2', 'the todos restored from the cache');
  const after = { state: text('#state'), rows: texts('#rows li'), stored: text('#stored'), input: stage.querySelector('#filter').value };
  const ok = first === 'nothing' && filtered.state === '{"text":"milk"}' && filtered.stored === 'todo/t1 todo/t2' && filtered.in_db === 'todo/t1 todo/t2'
    && after.state === '{"text":""}' && after.input === '' && after.rows.join() === 'Buy milk,Call Bo';
  return { ok, first, filtered, after };
}
