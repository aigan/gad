// The cache: the docs a tab confirmed, kept in IndexedDB so a returning page
// draws at once. Entries are scoped by build and user and stamped with their
// kind's shape version, so data an older page or another user wrote is
// dropped, never read; a restored doc is `cached` until its own resume is
// answered or a `tx` carries it, and is never written back as live. Each doc
// is its own entry, written as changes arrive and deleted when it is gone or
// its collection drops it, so nothing outlives its removal; eviction by size
// drops the highest tier first.
// Design: gux-test's finding *A simplified Gad good enough for the nexus*
// § 3.7, *The cache*; concept docs/concepts/cache.md.
//
// @tt-about cache
import { fresh } from './doc.mjs';

/** How long changed docs wait before they are written, so a burst is one write (ms). */
export const FLUSH_MS = 250;
/** The size the cache keeps under, in JSON characters of its entries. */
export const MAX_BYTES = 5_000_000;
const VERSION = 1;

const id_of = (ref) => `${ref.kind}/${ref.key}`;

/** The scope entries are written under: the page's build and its user. */
export const scope_of = (build, user) => JSON.stringify([build, user]);

/** A kind's shape version: `static shape` on its class, 1 when it has none. */
export const shape_of = (Kind) => Kind.shape ?? 1;

/**
 * What a restore may apply, from the scope's entries: `{keep, drop}`, `keep`
 * members before their collections, `drop` the ids to delete. An entry of a
 * kind `kind_of(name)` does not know (it throws) or of another shape is
 * dropped. A collection is kept whether or not its members' entries are: a
 * member without data is a row that loads by itself. Only one that lists a
 * member of a kind `kind_of` does not know is dropped, since that row could
 * never be made.
 */
export function plan_restore(entries, kind_of) {
  const kind = (name) => { try { return kind_of(name); } catch { return null; } };
  const keep = [];
  const drop = [];
  for (const e of entries) {
    const Kind = kind(e.kind);
    const valid = Kind && e.shape === shape_of(Kind) && e.version && e.data !== undefined;
    if (valid && (e.members ?? []).every((m) => kind(m.kind))) keep.push(e);
    else drop.push(e.id);
  }
  keep.sort((a, b) => (a.members ? 1 : 0) - (b.members ? 1 : 0));
  return { keep, drop };
}

/**
 * Which entries to evict so the rest fit `max_bytes`: from `metas`
 * `[{id, size, at, member_ids}]`, roots (entries no other lists as a member)
 * go with every member only they list, the highest `tier(ref)` first and the
 * oldest first within a tier. Returns the ids, in eviction order.
 */
export function plan_evict(metas, max_bytes, tier = () => 0) {
  const by_id = new Map(metas.map((m) => [m.id, m]));
  let total = 0;
  for (const m of metas) total += m.size;
  if (total <= max_bytes) return [];
  const listers = new Map(); // id → the ids of the entries that list it
  for (const m of metas) for (const id of m.member_ids ?? []) {
    if (!listers.has(id)) listers.set(id, new Set());
    listers.get(id).add(m.id);
  }
  const ref = (id) => { const i = id.indexOf('/'); return { kind: id.slice(0, i), key: id.slice(i + 1) }; };
  const roots = metas.filter((m) => !listers.get(m.id)?.size)
    .map((m) => ({ m, tier: tier(ref(m.id)) }))
    .sort((a, b) => b.tier - a.tier || a.m.at - b.m.at);
  const out = [];
  const evict = (id) => {
    const m = by_id.get(id);
    if (!m || out.includes(id)) return;
    out.push(id);
    total -= m.size;
    for (const member of m.member_ids ?? []) {
      const l = listers.get(member);
      l?.delete(id);
      if (!l?.size) evict(member);
    }
  };
  for (const { m } of roots) {
    if (total <= max_bytes) break;
    evict(m.id);
  }
  return out;
}

// ── IndexedDB, promised ────────────────────────────────────────────────

const done = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
const finished = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error);
  tx.onabort = () => reject(tx.error ?? new Error('aborted'));
});

/**
 * One tab's cache. Make it with `Cache.open`, `restore(link)` before the link
 * starts, then `attach(link)` to persist what the link confirms.
 */
export class Cache {
  /**
   * Opens the database `name` for `build` and `user` and deletes every entry
   * of another scope. `tier({kind, key})` ranks what eviction drops first
   * (higher first); `idb` is the IndexedDB factory.
   */
  static async open({ store, build, user, name = 'gad-cache', max_bytes = MAX_BYTES, tier = () => 0,
    flush_ms = FLUSH_MS, idb = globalThis.indexedDB } = {}) {
    const open = idb.open(name, VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      db.createObjectStore('docs', { keyPath: 'id' });
      const meta = db.createObjectStore('meta', { keyPath: 'id' });
      meta.createIndex('member', 'listed', { multiEntry: true });
    };
    const db = await done(open);
    const cache = new Cache({ db, store, build, user, max_bytes, tier, flush_ms });
    db.onversionchange = () => db.close(); // a newer page upgrades it; this one stops writing
    await cache.#drop_other_scopes();
    return cache;
  }

  constructor({ db, store, build, user, max_bytes, tier, flush_ms }) {
    Object.assign(this, { db, store, build, user, max_bytes, tier, flush_ms });
    this.scope = scope_of(build, user);
    this.link = null;
    this.dirty = new Map(); // id → doc
    this.timer = null;
    this.flushing = Promise.resolve();
    this.writes = 0; // entries written, for tests
    this.evicted = []; // ids evicted, for tests
  }

  /**
   * Applies the scope's valid entries to `link` as `cached` docs, and deletes
   * the invalid ones. Resolves with `{restored, dropped}` ids.
   */
  async restore(link) {
    const tx = this.db.transaction(['docs', 'meta'], 'readonly');
    const entries = (await done(tx.objectStore('docs').getAll())).filter((e) => e.scope === this.scope);
    const { keep, drop } = plan_restore(entries, (kind) => this.store.kind_of(kind));
    if (drop.length) await this.#delete(drop);
    link.restore(keep.map(({ kind, key, owner, version, data, members }) => ({ kind, key, owner, version, data, members })));
    return { restored: keep.map((e) => e.id), dropped: drop };
  }

  /** Persists what `link` confirms from now on, and flushes when the page is hidden or left. */
  attach(link) {
    this.link = link;
    link.on_doc = (doc) => this.mark(doc);
    if (typeof globalThis.addEventListener === 'function') {
      this.on_hide = () => { if (globalThis.document?.visibilityState !== 'visible') this.flush(); };
      globalThis.addEventListener('pagehide', this.on_hide);
      globalThis.addEventListener('visibilitychange', this.on_hide);
    }
    return this;
  }

  /** `doc` changed: write (or delete) it with the next flush. */
  mark(doc) {
    this.dirty.set(id_of(doc), doc);
    this.timer ??= setTimeout(() => this.flush(), this.flush_ms);
  }

  /** Writes what changed now, in one transaction; resolves when it is stored. */
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    const docs = [...this.dirty.values()];
    this.dirty.clear();
    this.flushing = this.flushing.then(() => (docs.length ? this.#write(docs) : null)).catch(() => {});
    return this.flushing;
  }

  /** Stops persisting and closes the database. */
  close() {
    clearTimeout(this.timer);
    if (this.link) this.link.on_doc = () => {};
    if (this.on_hide) {
      globalThis.removeEventListener('pagehide', this.on_hide);
      globalThis.removeEventListener('visibilitychange', this.on_hide);
    }
    this.db.close();
  }

  // ── writing ──────────────────────────────────────────────────────────

  #entry(doc, at) {
    const id = id_of(doc);
    const members = doc.members ? doc.members.map(({ kind, key }) => ({ kind, key })) : undefined;
    const owner = this.link?.meta.get(id)?.owner ?? null;
    const entry = { id, scope: this.scope, kind: doc.kind, key: doc.key, shape: shape_of(doc.constructor),
      owner, version: { ver_base: doc.version.ver_base, ver_g: doc.version.ver_g }, data: doc.data, ...(members ? { members } : {}) };
    const member_ids = members ? members.map(id_of) : [];
    // `listed` is what the member index reads: a member's id within this scope.
    const meta = { id, scope: this.scope, size: JSON.stringify(entry).length, at, member_ids, listed: member_ids.map((x) => this.#in_scope(x)) };
    return { entry, meta };
  }

  async #write(docs, retry = true) {
    // Another user's connection writes nothing under this one's scope.
    const actor = this.link?.actor ?? null;
    if (actor !== null && actor !== this.user) return;
    const at = Date.now();
    const tx = this.db.transaction(['docs', 'meta'], 'readwrite');
    const ended = finished(tx);
    const store = tx.objectStore('docs');
    const meta = tx.objectStore('meta');
    const dropped = new Set();
    for (const doc of docs) {
      const id = id_of(doc);
      const before = await done(meta.get(id));
      const was = before?.scope === this.scope ? before.member_ids : [];
      if (doc.gone || doc.data === undefined) {
        store.delete(id);
        meta.delete(id);
        for (const m of was) dropped.add(m);
        continue;
      }
      // Only what a live answer confirmed: a cached doc is never written back as live.
      // Nor a tentative doc: its source holds it for this connection only, so a reload asks for a new one.
      if (!fresh(doc) || !doc.version || doc.tentative) continue;
      const { entry, meta: m } = this.#entry(doc, at);
      store.put(entry);
      meta.put(m);
      this.writes++;
      for (const x of was) if (!m.member_ids.includes(x)) dropped.add(x);
    }
    // A member its collection dropped goes unless another stored collection
    // lists it or a reader in this tab holds it live (then it is written instead).
    for (const id of dropped) {
      const listed = await done(meta.index('member').count(this.#in_scope(id)));
      if (listed) continue;
      const doc = this.store.docs.get(id.replace('/', '#'));
      if (doc && this.link?.wants.get(id) && fresh(doc) && doc.version && !doc.tentative) {
        const { entry, meta: m } = this.#entry(doc, at);
        store.put(entry);
        meta.put(m);
        continue;
      }
      store.delete(id);
      meta.delete(id);
    }
    const metas = (await done(meta.getAll())).filter((m) => m.scope === this.scope);
    const evict = plan_evict(metas, this.max_bytes, this.tier);
    for (const id of evict) { store.delete(id); meta.delete(id); }
    this.evicted.push(...evict);
    try {
      await ended;
    } catch (e) {
      if (!retry || e?.name !== 'QuotaExceededError') throw e;
      // Over the browser's quota: keep half as much, then write again.
      this.max_bytes = Math.floor(this.max_bytes / 2);
      return this.#write(docs, false);
    }
  }

  #in_scope(id) { return `${this.scope}\n${id}`; }

  async #delete(ids) {
    const tx = this.db.transaction(['docs', 'meta'], 'readwrite');
    for (const id of ids) { tx.objectStore('docs').delete(id); tx.objectStore('meta').delete(id); }
    await finished(tx);
  }

  async #drop_other_scopes() {
    const tx = this.db.transaction(['docs', 'meta'], 'readwrite');
    const ended = finished(tx);
    const metas = await done(tx.objectStore('meta').getAll());
    const docs = await done(tx.objectStore('docs').getAllKeys());
    const mine = new Set(metas.filter((m) => m.scope === this.scope).map((m) => m.id));
    for (const m of metas) if (m.scope !== this.scope) tx.objectStore('meta').delete(m.id);
    for (const id of docs) if (!mine.has(id)) tx.objectStore('docs').delete(id);
    await ended;
  }
}
