// The browser half of the cache's tests (test/cache.test.mjs is node's
// planning): gad/cache.mjs on the browser's own IndexedDB, with links over its
// WebSocket to the smoke server's hub, whose source this page changes through
// /smoke-ctl/commit (scripts/smoke.mjs cache_hub). The first visit stores what
// the hub sent and reloads the page for real; the scenarios after it run on
// fresh stores and links in this page.
import { Doc, Store, can_act } from '../gad/doc.mjs';
import { Collection } from '../gad/collection.mjs';
import { Link, websocket_transport } from '../gad/link.mjs';
import { Cache } from '../gad/cache.mjs';

class Board extends Doc { static kind = 'board'; }
class Card extends Doc { static kind = 'card'; }
class List extends Collection { static kind = 'list'; }
class Tree extends Doc { static kind = 'tree'; }
// The same kind after its fields changed shape.
class CardV2 extends Doc { static kind = 'card'; static shape = 2; }

const DB = 'gad-smoke';
const STEP = 'gad-cache-smoke';

const req = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
const live = (d) => d.live && !d.cached && d.data !== undefined;
const commit = async (body) => (await fetch('/smoke-ctl/commit', { method: 'POST', body: JSON.stringify(body) })).json();

async function until(pred, what, ms = 5000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function wipe(name) {
  await req(indexedDB.deleteDatabase(name));
}

// What the database holds in `area` (`docs` or `meta`), read past the cache.
async function stored(name = DB, area = 'docs') {
  const db = await req(indexedDB.open(name));
  try {
    return await req(db.transaction(area).objectStore(area).getAll());
  } finally {
    db.close();
  }
}
const ids_in = async (name) => (await stored(name)).map((e) => e.id).sort();

// A tab: a store, its link to the hub as `user`, the cache restored into it
// and attached, holding `hold` ([kind, key] pairs); started unless `start` is false.
async function tab({ db = DB, build = 'dev', user = 'user:ann', kinds = [Board, Card, List, Tree], hold = [], max_bytes, tier, start = true } = {}) {
  const store = new Store().register(...kinds);
  const link = new Link({ store, build, retry_ms: 50,
    transport: websocket_transport(`ws://${location.host}/gad?user=${encodeURIComponent(user)}`) });
  const cache = await Cache.open({ store, build, user, name: db, max_bytes, tier, flush_ms: 10 });
  const restored = await cache.restore(link);
  cache.attach(link);
  const docs = {};
  for (const [kind, key] of hold) { docs[key] = store.peek(kind, key); link.sub(docs[key]); }
  if (start) link.start();
  return { store, link, cache, restored, docs, close: () => { link.stop(); cache.close(); } };
}

/** First visit: what the hub sent is stored, a collection with its members. */
async function first_visit() {
  for (const name of [DB, 'gad-smoke-scope', 'gad-smoke-shape', 'gad-smoke-evict']) await wipe(name);
  const t = await tab({ hold: [['board', 'b'], ['list', 'l']] });
  const { b, l } = t.docs;
  await until(() => live(b) && live(l) && l.members?.length === 2 && live(t.store.peek('card', 'c2')), 'the first answers');
  await t.cache.flush();
  const ids = await ids_in();
  t.close();
  const want = ['board/b', 'card/c1', 'card/c2', 'list/l'];
  return { ok: t.restored.restored.length === 0 && want.every((id) => ids.includes(id)), ids };
}

/**
 * After a real reload: the docs draw at once, `cached`, and refuse actions; a
 * cached doc is never written back; the resume replaces what changed while
 * away, confirms what did not, and only then may the doc be acted on.
 */
async function after_reload() {
  await commit({ changes: [{ kind: 'board', key: 'b', patch: { n: 5 } }] });
  const t = await tab({ hold: [['board', 'b'], ['list', 'l']], start: false });
  const { b, l } = t.docs;
  const drawn = { cached: b.cached, n: b.data?.n, members: l.members?.length, card: t.store.peek('card', 'c1').data?.t,
    refused: can_act(b), state: b.state };
  t.cache.mark(b);
  t.cache.mark(l);
  await t.cache.flush();
  const written_while_cached = t.cache.writes;
  t.link.start();
  const c1 = t.store.peek('card', 'c1');
  await until(() => live(b) && b.data.n === 5 && live(l) && live(c1), 'the resume answers');
  const after = { cached: b.cached, n: b.data.n, can: can_act(b), list_cached: l.cached, member_can: can_act(c1) };
  await t.cache.flush();
  const stored_n = (await stored()).find((e) => e.id === 'board/b')?.data.n;
  t.close();
  const ok = drawn.cached === true && drawn.n === 0 && drawn.members === 2 && drawn.card === 'one' && drawn.refused !== ''
    && written_while_cached === 0 && after.cached === false && after.can === '' && after.list_cached === false && after.member_can === '' && stored_n === 5;
  return { ok, drawn, written_while_cached, after, stored_n };
}

/** A member its collection drops leaves storage, though this tab still has it live; the others stay. */
async function removal() {
  const t = await tab({ hold: [['list', 'l']] });
  await until(() => live(t.docs.l) && live(t.store.peek('card', 'c2')), 'the list and its members');
  await commit({ changes: [{ kind: 'list', key: 'l', members: [{ kind: 'card', key: 'c1' }] }] });
  await until(() => t.docs.l.members.length === 1, 'the removal');
  await t.cache.flush();
  const ids = await ids_in();
  t.close();
  return { ok: ids.includes('list/l') && ids.includes('card/c1') && !ids.includes('card/c2'), ids };
}

/** Data an older build or another user wrote is dropped, never drawn. */
async function scope() {
  const db = 'gad-smoke-scope';
  const old = await tab({ db, build: 'old', hold: [['board', 'b']] });
  await until(() => live(old.docs.b), 'the old build\'s answer');
  await old.cache.flush();
  old.close();
  const before = (await ids_in(db)).length;
  const now = await tab({ db, hold: [['board', 'b']], start: false });
  const build = { restored: now.restored.restored.length, drawn: now.docs.b.data !== undefined };
  now.close();
  const left = (await ids_in(db)).length + (await stored(db, 'meta')).length;
  const ann = await tab({ db, hold: [['board', 'b']] });
  await until(() => live(ann.docs.b), 'ann\'s answer');
  await ann.cache.flush();
  ann.close();
  const bo = await tab({ db, user: 'user:bo', hold: [['board', 'b']], start: false });
  const user = { restored: bo.restored.restored.length, drawn: bo.docs.b.data !== undefined };
  bo.close();
  const ok = before === 1 && build.restored === 0 && !build.drawn && left === 0 && user.restored === 0 && !user.drawn;
  return { ok, before, build, left, user };
}

/** A kind whose shape version moved drops its entries, and the collections that list them. */
async function shape() {
  const db = 'gad-smoke-shape';
  const t = await tab({ db, hold: [['list', 'l'], ['board', 'b']] });
  await until(() => live(t.docs.l) && live(t.docs.b) && live(t.store.peek('card', 'c1')), 'the answers');
  await t.cache.flush();
  t.close();
  const t2 = await tab({ db, kinds: [Board, CardV2, List, Tree], hold: [['list', 'l'], ['board', 'b']], start: false });
  const { restored, dropped } = t2.restored;
  const drawn = { list: t2.docs.l.data !== undefined, card: t2.store.peek('card', 'c1').data !== undefined, board: t2.docs.b.cached };
  t2.close();
  const ok = restored.join() === 'board/b' && dropped.includes('card/c1') && dropped.includes('list/l')
    && !drawn.list && !drawn.card && drawn.board === true;
  return { ok, restored, dropped: dropped.sort(), drawn };
}

/** Over the size budget the highest tier goes first: other boards, then the chosen board, then the tree. */
async function eviction() {
  const db = 'gad-smoke-evict';
  const tier = ({ kind, key }) => (kind === 'tree' ? 0 : key === 'chosen' ? 1 : 2);
  const hold = [['board', 'e1'], ['board', 'e2'], ['board', 'chosen'], ['tree', 't']];
  const t = await tab({ db, max_bytes: 2500, tier, hold });
  await until(() => Object.values(t.docs).every(live), 'the answers');
  await t.cache.flush();
  const ids = await ids_in(db);
  const evicted = [...t.cache.evicted].sort();
  t.close();
  return { ok: ids.join() === 'board/chosen,tree/t' && evicted.includes('board/e1') && evicted.includes('board/e2'), ids, evicted };
}

/** A cache from the source's earlier start is replaced by its resume, never confirmed. */
async function old_ver_base() {
  await commit({ restart: 'B' });
  const t = await tab({ hold: [['board', 'b']], start: false });
  const { b } = t.docs;
  const drawn = { ver_base: b.version?.ver_base, cached: b.cached, refused: can_act(b) };
  t.link.start();
  await until(() => live(b) && b.version.ver_base === 'B', 'the resume under B');
  await t.cache.flush();
  const stored_base = (await stored()).find((e) => e.id === 'board/b')?.version.ver_base;
  t.close();
  return { ok: drawn.ver_base === 'A' && drawn.cached && drawn.refused !== '' && stored_base === 'B', drawn, stored_base };
}

async function run(steps, results) {
  for (const [name, fn] of Object.entries(steps)) {
    try { results[name] = await fn(); } catch (e) { results[name] = { ok: false, error: String(e) }; }
  }
}

let results = JSON.parse(sessionStorage.getItem(STEP) ?? 'null');
if (results === null) {
  results = {};
  await run({ first_visit }, results);
  if (results.first_visit.ok) {
    sessionStorage.setItem(STEP, JSON.stringify(results));
    location.reload();
    await new Promise(() => {}); // the reload ends this page
  }
} else {
  sessionStorage.removeItem(STEP);
  await run({ after_reload, removal, scope, shape, eviction, old_ver_base }, results);
}
const pass = Object.values(results).every((r) => r.ok) && Object.keys(results).length === 7;
document.getElementById('result').textContent = JSON.stringify(results, null, 1);
document.body.dataset.smoke = pass ? 'pass' : 'fail';
// The runner reads this posted copy: virtual time would not wait for the sockets.
await fetch('/smoke-ctl/result', { method: 'POST', body: document.body.outerHTML });
