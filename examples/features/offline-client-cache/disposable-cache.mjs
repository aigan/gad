// The cache: the docs a page confirmed are kept in IndexedDB, so the next page load draws them
// before the hub has answered. "Reload" here makes what a new page load makes: a new store, a
// new link and a new Cache on the same database. The source and the hub stay, as a server does.
import { Doc, can_act } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { Cache } from '../../../gad/cache.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
const DB = 'gad-guide-disposable-cache';

export default async function demo(stage) {
  stage.innerHTML = `
    <p class="muted" id="scope"></p>
    <p class="muted">restored from IndexedDB: <output id="restored"></output></p>
    <p class="value" id="todo"></p>
    <p class="muted">may act: <output id="act"></output></p>
    <div class="row"><button id="rename">Ann renames it</button><button id="start">Start the link</button></div>
    <div class="row"><button id="reload">Reload the page</button><button id="build">Reload as build b2</button>
      <button id="user">Reload as bo</button></div>`;
  const $ = (id) => stage.querySelector(`#${id}`);
  // Each run of the demo starts from an empty database.
  await new Promise((done) => { const req = indexedDB.deleteDatabase(DB); req.onsuccess = req.onerror = req.onblocked = done; });
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk' } }] });
  let page = null;
  let loads = 0;
  let loading = false;

  async function load(build, user) {
    if (loading) return; // a second press while one reload is under way
    loading = true;
    // Leaving the old page: a real one flushes the cache when it is hidden; here we ask for it.
    if (page) { await page.cache.flush(); page.view.disconnect(); page.cache.close(); page.tab.link.stop(); }
    const tab = world.tab(`load${++loads}`, { actor: user, start: false });
    // The order that matters: open, restore into the link, attach, and only then start the link.
    const cache = await Cache.open({ store: tab.store, build, user, name: DB });
    const { restored } = await cache.restore(tab.link);
    cache.attach(tab.link);
    $('scope').textContent = `build ${build} · ${user}`;
    $('restored').textContent = `${restored.length} ${restored.join(' ')}`.trim();
    const view = track($('todo'), () => {
      const todo = tab.store.doc('todo', 't1');
      const how = todo.data === undefined ? 'no data yet' : todo.cached ? 'cached' : 'live';
      $('todo').textContent = `${todo.data?.name ?? '…'} (${how})`;
      $('act').textContent = can_act(todo) || 'yes';
      $('rename').disabled = can_act(todo) !== '';
    });
    page = { tab, cache, view, build, user };
    loading = false;
  }

  await load('b1', 'user:ann');
  page.tab.link.start();
  $('start').onclick = () => page.tab.link.start();
  $('rename').onclick = () => page.tab.store.doc('todo', 't1').action('set', { name: 'Buy oat milk' });
  $('reload').onclick = () => load(page.build, page.user);
  $('build').onclick = () => load('b2', page.user);
  $('user').onclick = () => load(page.build, 'user:bo');

  return () => { page.view.disconnect(); page.cache.close(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const first = text('#restored');
  await until(() => text('#todo') === 'Buy milk (live)', 'the first visit drawn');
  click('#rename');
  await until(() => text('#todo') === 'Buy oat milk (live)', 'the rename confirmed');
  click('#reload');
  await until(() => text('#todo') === 'Buy oat milk (cached)', 'the reload drawn from the cache');
  const cached = { restored: text('#restored'), act: text('#act'), disabled: stage.querySelector('#rename').disabled };
  click('#start');
  await until(() => text('#todo') === 'Buy oat milk (live)' && text('#act') === 'yes', 'the hub confirming the cached doc');
  click('#build');
  await until(() => text('#scope') === 'build b2 · user:ann' && text('#todo') === '… (no data yet)', 'the reload as another build');
  const build = text('#restored');
  click('#start');
  await until(() => text('#todo') === 'Buy oat milk (live)', 'build b2 reading from the hub');
  click('#user');
  await until(() => text('#scope') === 'build b2 · user:bo' && text('#todo') === '… (no data yet)', 'the reload as another user');
  const user = text('#restored');
  const ok = first === '0' && cached.restored === '1 todo/t1' && cached.disabled
    && cached.act === 'it is drawn from memory and not yet confirmed' && build === '0' && user === '0';
  return { ok, first, cached, build, user };
}
