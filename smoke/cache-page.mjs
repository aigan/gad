// The browser half of the cache's tests (test/cache.test.mjs is node's
// planning): gad/cache.mjs on the browser's own IndexedDB, with links over its
// WebSocket to the smoke server's hub, whose source this page changes through
// /smoke-ctl/commit (tools/smoke.mjs cache_hub). The first visit stores what
// the hub sent and reloads the page for real; the scenarios after it run on
// fresh stores and links in this page.
import { detached } from '../gad/engine.mjs';
import { Doc, can_act } from '../gad/doc.mjs';
import { Store } from '../gad/store.mjs';
import { Collection } from '../gad/collection.mjs';
import { Link, websocket_transport } from '../gad/link.mjs';
import { Cache } from '../gad/cache.mjs';

class Board extends Doc { static kind = 'board'; }
class Card extends Doc { static kind = 'card'; }
class List extends Collection { static kind = 'list'; }
class Tree extends Doc { static kind = 'tree'; }
class Log extends Doc { static kind = 'log'; }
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
// and attached, holding `hold` ([kind, key] pairs); started unless `start` is
// false. Each held list whose key is in `rows` has a reader of its rows, as a
// page that draws them: that reader is what holds the members, a hold on the
// list holds the list alone.
async function tab({ db = DB, build = 'dev', user = 'user:ann', kinds = [Board, Card, List, Tree], hold = [], rows = [],
  max_bytes, tier, start = true } = {}) {
  const store = new Store().register(...kinds);
  const link = new Link({ store, build, retry_ms: 50,
    transport: websocket_transport(`ws://${location.host}/gad?user=${encodeURIComponent(user)}`) });
  const cache = await Cache.open({ store, build, user, name: db, max_bytes, tier, flush_ms: 10 });
  const restored = await cache.restore(link);
  cache.attach(link);
  const docs = {};
  for (const [kind, key] of hold) { docs[key] = store.peek(kind, key); link.sub(docs[key]); }
  const readers = rows.map((key) => detached(() => { docs[key].combined(); }));
  if (start) link.start();
  return { store, link, cache, restored, docs, close: () => { for (const r of readers) r.dispose(); link.stop(); cache.close(); } };
}

// Starts the link of a tab that holds nothing: its cache writes only once welcomed.
async function welcomed(t) {
  t.link.start();
  await until(() => t.link.actor !== null, 'the welcome');
}

/** First visit: what the hub sent is stored, a collection with its members. */
async function first_visit() {
  for (const name of [DB, 'gad-smoke-scope', 'gad-smoke-shape', 'gad-smoke-evict', 'gad-smoke-stream']) await wipe(name);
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
  const t = await tab({ hold: [['board', 'b'], ['list', 'l']], rows: ['l'], start: false });
  const { b, l } = t.docs;
  const drawn = { cached: b.cached, n: b.data?.n, members: l.members?.length, card: t.store.peek('card', 'c1').data?.t,
    refused: can_act(b), state: b.state };
  // A write would restamp its meta's `at`, so equal records mean nothing was written back.
  const records = async () => JSON.stringify([await stored(), await stored(DB, 'meta')]);
  const before = await records();
  t.link.actor = 'user:ann'; // as its welcome will, so only `cached` holds the write back
  t.cache.mark(b, t.link.actor);
  t.cache.mark(l, t.link.actor);
  await t.cache.flush();
  const written_while_cached = await records() !== before;
  t.link.start();
  // The reader of the rows holds c1: its own resume confirms it, the list's answer does not.
  const c1 = t.store.peek('card', 'c1');
  await until(() => live(b) && b.data.n === 5 && live(l) && live(c1), 'the resume answers');
  const after = { cached: b.cached, n: b.data.n, can: can_act(b), list_cached: l.cached, member_can: can_act(c1) };
  await t.cache.flush();
  const stored_n = (await stored()).find((e) => e.id === 'board/b')?.data.n;
  t.close();
  const ok = drawn.cached === true && drawn.n === 0 && drawn.members === 2 && drawn.card === 'one' && drawn.refused !== ''
    && !written_while_cached && after.cached === false && after.can === '' && after.list_cached === false && after.member_can === '' && stored_n === 5;
  return { ok, drawn, written_while_cached, after, stored_n };
}

/** A member its collection drops leaves storage once the reader of the rows has let it go; the others stay. */
async function removal() {
  const t = await tab({ hold: [['list', 'l']], rows: ['l'] });
  const c2 = t.store.peek('card', 'c2');
  await until(() => live(t.docs.l) && live(c2), 'the list and its members');
  await commit({ changes: [{ kind: 'list', key: 'l', members: [{ kind: 'card', key: 'c1' }] }] });
  await until(() => t.docs.l.members.length === 1 && t.store.idle.has(c2), 'the removal, and c2 unused');
  t.store.evict_idle(); // what the store does itself once c2 has been unused for its `idle_ms`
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

/**
 * A kind whose shape version moved drops its entries. A list that names them
 * is kept: it draws at once, those rows without data (`initiating` until the
 * link is up), and each row loads by itself and is stored in the new shape.
 */
async function shape() {
  const db = 'gad-smoke-shape';
  const t = await tab({ db, hold: [['list', 'l'], ['board', 'b']] });
  await until(() => live(t.docs.l) && live(t.docs.b) && live(t.store.peek('card', 'c1')), 'the answers');
  await t.cache.flush();
  t.close();
  const t2 = await tab({ db, kinds: [Board, CardV2, List, Tree], hold: [['list', 'l'], ['board', 'b']], rows: ['l'], start: false });
  const { restored, dropped } = t2.restored;
  const { l } = t2.docs;
  const rows = () => l.combined().rows.map((r) => r.doc);
  const drawn = { list: l.cached, rows: rows().map((d) => d.data?.t ?? d.state), board: t2.docs.b.cached };
  t2.link.start();
  await until(() => live(l) && rows().every(live), 'the list and its rows');
  const loaded = rows().map((d) => d.data.t);
  await t2.cache.flush();
  const stored_shapes = (await stored(db)).filter((e) => e.kind === 'card').map((e) => e.shape);
  t2.close();
  const ok = restored.join() === 'board/b,list/l' && dropped.join() === 'card/c1,card/c2' && drawn.list === true && drawn.board === true
    && drawn.rows.join() === 'initiating,initiating' && loaded.join() === 'one,two' && stored_shapes.join() === '2,2';
  return { ok, restored, dropped, drawn, loaded, stored_shapes };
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
  t.close();
  return { ok: ids.join() === 'board/chosen,tree/t', ids };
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

/**
 * On real IndexedDB: a database of the older layout is made anew, a log's
 * appends add parts beside its entry, a later page restores the whole stream,
 * and a gone log takes its parts with it.
 */
async function stream() {
  const db = 'gad-smoke-stream';
  const old = indexedDB.open(db, 1);
  old.onupgradeneeded = () => {
    old.result.createObjectStore('docs', { keyPath: 'id' });
    old.result.createObjectStore('meta', { keyPath: 'id' }).createIndex('member', 'listed', { multiEntry: true });
  };
  (await req(old)).close();
  const t = await tab({ db, kinds: [Log], start: false });
  t.link.restore([{ kind: 'log', key: 'l', owner: 'o', version: { ver_base: 'A', ver_g: 1 }, data: {},
    stream: { id: 's', at: 0, end: 2, items: ['a', 'b'] } }]);
  const doc = t.store.peek('log', 'l');
  await welcomed(t);
  t.store.set_facts(doc, { cached: false, live: true });
  t.cache.mark(doc, t.link.actor);
  await t.cache.flush();
  t.store.apply(doc, { append: { stream: 's', at: 2, end: 3, items: ['c'] }, version: { ver_base: 'A', ver_g: 2 } });
  t.cache.mark(doc, t.link.actor);
  await t.cache.flush();
  const parts = (await stored(db, 'stream')).map((p) => p.items.join(''));
  t.close();
  const t2 = await tab({ db, kinds: [Log], start: false });
  const log = t2.store.peek('log', 'l');
  const restored = { items: log.stream?.items.join(''), end: log.stream?.end, cached: log.cached };
  await welcomed(t2);
  t2.cache.mark({ kind: 'log', key: 'l', gone: true }, t2.link.actor);
  await t2.cache.flush();
  const left = (await stored(db, 'stream')).length + (await stored(db)).length;
  t2.close();
  const ok = parts.join() === 'ab,c' && restored.items === 'abc' && restored.end === 3 && restored.cached === true && left === 0;
  return { ok, parts, restored, left };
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
  // shape runs before removal, while the hub's list still names both cards.
  await run({ after_reload, shape, removal, scope, eviction, old_ver_base, stream }, results);
}
const pass = Object.values(results).every((r) => r.ok) && Object.keys(results).length === 8;
document.getElementById('result').textContent = JSON.stringify(results, null, 1);
document.body.dataset.smoke = pass ? 'pass' : 'fail';
// The runner reads this posted copy: virtual time would not wait for the sockets.
await fetch('/smoke-ctl/result', { method: 'POST', body: document.body.outerHTML });
