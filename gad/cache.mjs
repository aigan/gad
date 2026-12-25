// The cache: the docs a tab confirmed, kept in IndexedDB so a returning page
// draws at once. Entries are scoped by build and user and stamped with their
// kind's shape version, so data an older page or another user wrote is
// dropped, never read; a restored doc is `cached` until its own resume is
// answered or a `tx` carries it, and is never written back as live. Each doc
// is its own entry, written as changes arrive and deleted when it is gone or
// its collection drops it, so nothing outlives its removal; eviction by size
// drops the highest tier first.
// guide/16-cache.html shows a returning page drawn from the cache.
//
// @tt-about cache
import { fresh, doc_id, wire_id, parse_wire_id } from './doc.mjs';

/** @typedef {import('./doc.mjs').Doc} Doc */
/** @typedef {import('./doc.mjs').Ref} Ref */

/** How long changed docs wait before they are written, so a burst is one write (ms). */
export const FLUSH_MS = 250;
/** The size the cache keeps under, in JSON characters of its entries. */
export const MAX_BYTES = 5_000_000;
const VERSION = 1;

/** @param {Ref} ref */
const id_of = (ref) => wire_id(ref);
/** @param {string} id */
const ref_of = (id) => { const [kind, key] = parse_wire_id(id); return { kind, key }; };
// Only what a live answer confirmed: a cached doc is never written back as live.
// Nor a tentative doc: its source holds it for this connection only, so a reload asks for a new one.
/** @param {Doc} doc */
const storable = (doc) => fresh(doc) && Boolean(doc.version) && !doc.tentative;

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
  const roots = metas.filter((m) => !listers.get(m.id)?.size)
    .map((m) => ({ m, tier: tier(ref_of(m.id)) }))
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
// A failed request aborts its transaction, and `tx.error` is null until the
// abort event, so only that event settles the failure.
const finished = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onabort = () => reject(tx.error ?? new Error('aborted'));
});
// An entry and its meta are only ever removed together, so they never part.
const remove_entry = (tx, id) => {
  tx.objectStore('docs').delete(id);
  tx.objectStore('meta').delete(id);
};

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
    link.restore(keep);
    return { restored: keep.map((e) => e.id), dropped: drop };
  }

  /** Persists what `link` confirms from now on, and flushes when the page is hidden or left. */
  attach(link) {
    this.link = link;
    link.on_doc = (doc) => this.mark(doc);
    if (typeof globalThis.addEventListener === 'function') {
      this.on_hide = () => { if (globalThis.document?.visibilityState !== 'visible') this.#flush_unwaited(); };
      globalThis.addEventListener('pagehide', this.on_hide);
      globalThis.addEventListener('visibilitychange', this.on_hide);
    }
    return this;
  }

  /** `doc` changed: write (or delete) it with the next flush. */
  mark(doc) {
    this.dirty.set(id_of(doc), doc);
    this.timer ??= setTimeout(() => this.#flush_unwaited(), this.flush_ms);
  }

  /**
   * Writes what changed now, in one transaction; resolves when it is stored.
   * A failed write rejects and keeps its docs marked for a later flush.
   */
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    // Taken only once an earlier write has settled, so what it failed to store is in this one.
    const written = this.flushing.then(async () => {
      const docs = [...this.dirty.values()];
      this.dirty.clear();
      if (docs.length === 0) return;
      try {
        await this.#write(docs);
      } catch (e) {
        for (const doc of docs) if (!this.dirty.has(id_of(doc))) this.dirty.set(id_of(doc), doc);
        throw e;
      }
    });
    this.flushing = written.catch(() => {});
    return written;
  }

  // A flush no caller waits for: a failed one has kept its docs marked.
  #flush_unwaited() {
    this.flush().catch(() => {});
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
    const owner = this.link?.owner_of(doc) ?? null;
    const entry = { id, scope: this.scope, kind: doc.kind, key: doc.key, shape: shape_of(doc.constructor),
      owner, version: { ver_base: doc.version.ver_base, ver_g: doc.version.ver_g }, data: doc.data, ...(members ? { members } : {}),
      ...(doc.stream ? { stream: doc.stream } : {}) };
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
    // The members stored with `id`'s entry in this scope.
    const members_of = async (id) => {
      const before = await done(meta.get(id));
      return before?.scope === this.scope ? before.member_ids : [];
    };
    // Writes `doc`'s entry over one that listed `was`; what it no longer lists is dropped.
    /**
     * @param {Doc} doc
     * @param {string[]} was
     */
    const put = (doc, was) => {
      const { entry, meta: m } = this.#entry(doc, at);
      store.put(entry);
      meta.put(m);
      for (const x of was) if (!m.member_ids.includes(x)) dropped.add(x);
    };
    try {
      for (const doc of docs) {
        const id = id_of(doc);
        const was = await members_of(id);
        if (doc.gone || doc.data === undefined) {
          remove_entry(tx, id);
          for (const m of was) dropped.add(m);
          continue;
        }
        if (storable(doc)) put(doc, was);
      }
      // A member its collection dropped goes unless another stored collection
      // lists it or a reader in this tab holds it live (then it is written instead).
      // What a deleted or rewritten member no longer lists is dropped in turn; an
      // id leaves the set when visited, so a later drop visits it again.
      for (const id of dropped) {
        dropped.delete(id);
        const listed = await done(meta.index('member').count(this.#in_scope(id)));
        if (listed) continue;
        const was = await members_of(id);
        const doc = this.store.docs.get(doc_id(ref_of(id)));
        if (doc && this.link?.holding(doc).holds && storable(doc)) {
          put(doc, was);
          continue;
        }
        remove_entry(tx, id);
        for (const x of was) dropped.add(x);
      }
      const metas = (await done(meta.getAll())).filter((m) => m.scope === this.scope);
      const evict = plan_evict(metas, this.max_bytes, this.tier);
      for (const id of evict) remove_entry(tx, id);
      await ended;
    } catch (thrown) {
      // A failed put shows here as the AbortError of a later request; the
      // transaction's own error says why. One that still commits failed in this code.
      const e = await ended.then(() => thrown, (cause) => cause);
      if (!retry || e?.name !== 'QuotaExceededError') throw e;
      // Over the browser's quota: keep half as much, then write again.
      this.max_bytes = Math.floor(this.max_bytes / 2);
      return this.#write(docs, false);
    }
  }

  #in_scope(id) { return `${this.scope}\n${id}`; }

  async #delete(ids) {
    const tx = this.db.transaction(['docs', 'meta'], 'readwrite');
    for (const id of ids) remove_entry(tx, id);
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
