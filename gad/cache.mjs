// The cache: the docs a tab confirmed, kept in IndexedDB so a returning page
// draws at once. Entries are scoped by build and user and stamped with their
// kind's shape version, so data an older page or another user wrote is
// dropped, never read; a restored doc is `cached` until its own resume is
// answered or a `tx` carries it, and is never written back as live. Each doc
// is its own entry, written as changes arrive and deleted when it is gone or
// its collection drops it, so nothing outlives its removal; eviction by size
// drops the highest tier first. A doc's stream is stored beside its entry in
// parts that are only ever added, so an append rewrites no stored item.
// guide/16-cache.html shows a returning page drawn from the cache.
//
// @tt-about cache
import { fresh, doc_id, source_error } from './doc.mjs';
import { wire_id, parse_wire_id } from './wire.mjs';

/** @typedef {import('./doc.mjs').Ref} Ref */
/** @typedef {import('./doc.mjs').Doc & {members?: readonly Ref[]}} Doc a collection also holds `members` */
/** @typedef {import('./store.mjs').Store} Store */
/** @typedef {import('./doc.mjs').Stream} Stream */
/** @typedef {import('./doc.mjs').Version} Version */
/** @typedef {import('./link.mjs').Link} Link */
/**
 * A doc waiting to be written. `removal`: the cache's user confirmed it gone, without data or refused on subscription.
 * @typedef {{doc: Doc, actor: string|null, removal: boolean}} MarkedDoc
 */
/**
 * A stored doc.
 * @typedef {{id: string, scope: string, kind: string, key: string, shape: number, owner: string|null,
 *   version: Version, data: unknown, members?: Ref[]}} Entry
 */
/**
 * An entry as read back from IndexedDB, not yet validated: its version may be missing.
 * @typedef {Omit<Entry, 'version'> & {version?: Version}} StoredEntry
 */
/**
 * What a meta keeps of a stored stream, and of one too long to store.
 * @typedef {{id: string, at: number, end: number, count: number, parts: number, size: number, over?: undefined}} HeldStream
 * @typedef {{id: string, at: number, over: true, end?: undefined, count?: undefined, parts?: undefined, size?: undefined}} OverStream
 * @typedef {HeldStream|OverStream} StoredStream
 */
/**
 * An entry's row in the `meta` store: `size` in JSON characters, `at` when it was written (ms),
 * `listed` its members' ids within its scope.
 * @typedef {{id: string, scope: string, size: number, at: number, member_ids: string[], listed: string[],
 *   stream?: StoredStream}} Meta
 */

/** How long changed docs wait before they are written, so a burst is one write (ms). */
export const FLUSH_MS = 250;
/** The size the cache keeps under, in JSON characters of its entries. */
export const MAX_BYTES = 5_000_000;
const VERSION = 2;
const STORES = ['docs', 'meta', 'stream'];

/** @param {Ref} ref */
const id_of = (ref) => wire_id(ref);
/** @param {string} id */
const ref_of = (id) => { const [kind, key] = parse_wire_id(id); return { kind, key }; };
// Only what a live answer confirmed: a cached doc is never written back as live.
// Nor a tentative doc: its source holds it for this connection only, so a reload asks for a new one.
/** @param {Doc} doc */
const storable = (doc) => fresh(doc) && Boolean(doc.version) && !doc.tentative;

// The key of the `n`th part of `id`'s stream. An id may hold a newline, `n` never does.
/** @param {string} id @param {number} n */
const part_key = (id, n) => `${id}\n${n}`;
/** @param {string} key */
const part_owner = (key) => key.slice(0, key.lastIndexOf('\n'));

/**
 * The scope entries are written under: the page's build and its user.
 * @param {{build: string, user: string}} of
 */
export const scope_of = ({ build, user }) => {
  if (build === undefined) throw new TypeError('a cache needs a build');
  if (user === undefined) throw new TypeError('a cache needs a user');
  return JSON.stringify([build, user]);
};

/**
 * A kind's shape version: `static shape` on its class, 1 when it has none.
 * @param {typeof import('./doc.mjs').Doc & {shape?: number}} Kind
 */
export const shape_of = (Kind) => Kind.shape ?? 1;

/**
 * What a restore may apply, from the scope's entries: `{keep, drop}`, `keep`
 * members before their collections, `drop` the ids to delete. An entry of a
 * kind `kind_of(name)` does not know (it throws) or of another shape is
 * dropped. A collection is kept whether or not its members' entries are: a
 * member without data is a row that loads by itself. Only one that lists a
 * member of a kind `kind_of` does not know is dropped, since that row could
 * never be made.
 * @param {StoredEntry[]} entries
 * @param {(name: string) => typeof import('./doc.mjs').Doc} kind_of
 * @returns {{keep: Entry[], drop: string[]}}
 */
export function plan_restore(entries, kind_of) {
  /** @param {string} name */
  const kind = (name) => { try { return kind_of(name); } catch { return null; } };
  /** @type {Entry[]} */
  const keep = [];
  /** @type {string[]} */
  const drop = [];
  for (const e of entries) {
    const Kind = kind(e.kind);
    const valid = Kind && e.shape === shape_of(Kind) && e.version && e.data !== undefined;
    if (valid && (e.members ?? []).every((m) => kind(m.kind))) keep.push(/** @type {Entry} */ (e));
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
 * @param {Pick<Meta, 'id'|'size'|'at'|'member_ids'>[]} metas
 * @param {number} max_bytes
 * @param {(ref: Ref) => number} [tier]
 * @returns {string[]}
 */
export function plan_evict(metas, max_bytes, tier = () => 0) {
  const by_id = new Map(metas.map((m) => [m.id, m]));
  let total = 0;
  for (const m of metas) total += m.size;
  if (total <= max_bytes) return [];
  /** @type {Map<string, Set<string>>} */
  const listers = new Map(); // id → the ids of the entries that list it
  for (const m of metas) for (const id of m.member_ids) {
    if (!listers.has(id)) listers.set(id, new Set());
    /** @type {Set<string>} */ (listers.get(id)).add(m.id);
  }
  const roots = metas.filter((m) => !listers.get(m.id)?.size)
    .map((m) => ({ m, tier: tier(ref_of(m.id)) }))
    .sort((a, b) => b.tier - a.tier || a.m.at - b.m.at);
  /** @type {string[]} */
  const out = [];
  /** @param {string} id */
  const evict = (id) => {
    const m = by_id.get(id);
    if (!m || out.includes(id)) return;
    out.push(id);
    total -= m.size;
    for (const member of m.member_ids) {
      const l = /** @type {Set<string>} */ (listers.get(member));
      l.delete(id);
      if (!l.size) evict(member);
    }
  };
  for (const { m } of roots) {
    if (total <= max_bytes) break;
    evict(m.id);
  }
  return out;
}

// ── IndexedDB, promised ────────────────────────────────────────────────

/**
 * @template T
 * @param {IDBRequest<T>} req
 * @returns {Promise<T>}
 */
const done = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
// A failed request aborts its transaction, and `tx.error` is null until the
// abort event, so only that event settles the failure.
/**
 * @param {IDBTransaction} tx
 * @returns {Promise<void>}
 */
const finished = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onabort = () => reject(tx.error ?? new Error('aborted'));
});
// `stored` is what a meta keeps of its stream, if it has one.
/** @param {IDBTransaction} tx @param {string} id @param {{parts?: number}|undefined} stored */
const remove_parts = (tx, id, stored) => {
  for (let n = 0; n < (stored?.parts ?? 0); n++) tx.objectStore('stream').delete(part_key(id, n));
};
// An entry, its meta and its stream's parts are only ever removed together, so they never part.
/** @param {IDBTransaction} tx @param {string} id @param {Meta|undefined} meta */
const remove_entry = (tx, id, meta) => {
  tx.objectStore('docs').delete(id);
  tx.objectStore('meta').delete(id);
  remove_parts(tx, id, meta?.stream);
};

/**
 * Stores what `stream` adds to `stored` as one more part, and returns what the meta keeps of it:
 * `{id, at, end, count, parts, size}`, or `{id, at, over: true}` for a stream of more than `room`
 * characters, of which nothing is stored. An item of a stream never changes, so what is stored of
 * the same `id` from the same `at` stays, also when it reaches past `stream`: another tab wrote it.
 * @param {IDBTransaction} tx
 * @param {{id: string, stream: Stream|null|undefined, stored: StoredStream|undefined, room: number}} of
 * @returns {StoredStream|undefined}
 */
function put_stream(tx, { id, stream, stored, room }) {
  if (!stream) {
    remove_parts(tx, id, stored);
    return undefined;
  }
  const goes_on = stored?.id === stream.id && stored.at === stream.at;
  if (goes_on && (stored.over || stream.end <= stored.end)) return stored;
  if (!goes_on) remove_parts(tx, id, stored);
  const held = goes_on ? /** @type {HeldStream} */ (stored) : { count: 0, parts: 0, size: 0 };
  const part = { part: part_key(id, held.parts), items: stream.items.slice(held.count) };
  const size = held.size + JSON.stringify(part).length;
  if (size > room) {
    remove_parts(tx, id, held);
    return { id: stream.id, at: stream.at, over: true };
  }
  tx.objectStore('stream').put(part);
  return { id: stream.id, at: stream.at, end: stream.end, count: stream.items.length, parts: held.parts + 1, size };
}

/**
 * One tab's cache. Make it with `Cache.open`, `restore(link)` before the link
 * starts, then `attach(link)` to persist what the link confirms.
 */
export class Cache {
  /** @type {WeakMap<Doc, MarkedDoc>} */
  #marked = new WeakMap();

  /**
   * Opens the database `name` for `build` and `user` and deletes every entry
   * of another scope. `tier({kind, key})` ranks what eviction drops first
   * (higher first); `idb` is the IndexedDB factory.
   * @param {{store: Store, build: string, user: string, name?: string, max_bytes?: number,
   *   tier?: (ref: Ref) => number, flush_ms?: number, idb?: IDBFactory}} options
   */
  static async open({ store, build, user, name = 'gad-cache', max_bytes = MAX_BYTES, tier = () => 0,
    flush_ms = FLUSH_MS, idb = globalThis.indexedDB }) {
    scope_of({ build, user }); // Check before opening can upgrade and empty the database.
    const open = idb.open(name, VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      // It is a cache: an older layout is dropped, not converted.
      for (const old of [...db.objectStoreNames]) db.deleteObjectStore(old);
      db.createObjectStore('stream', { keyPath: 'part' });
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

  /**
   * @param {{db: IDBDatabase, store: Store, build: string, user: string, max_bytes: number,
   *   tier: (ref: Ref) => number, flush_ms: number}} options
   */
  constructor({ db, store, build, user, max_bytes, tier, flush_ms }) {
    this.db = db;
    this.store = store;
    this.build = build;
    this.user = user;
    this.max_bytes = max_bytes;
    this.tier = tier;
    this.flush_ms = flush_ms;
    this.scope = scope_of({ build, user });
    /** @type {Link|null} */
    this.link = null;
    /** @type {Map<string, MarkedDoc>} */
    this.dirty = new Map(); // id → latest mark waiting to be written
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    this.timer = undefined;
    this.flushing = Promise.resolve();
  }

  /**
   * Applies the scope's valid entries to `link` as `cached` docs, and deletes
   * the invalid ones. Resolves with `{restored, dropped}` ids.
   * @param {Link} link
   * @returns {Promise<{restored: string[], dropped: string[]}>}
   */
  async restore(link) {
    const tx = this.db.transaction(STORES, 'readonly');
    const [docs, metas, parts] = await Promise.all(STORES.map((name) => done(tx.objectStore(name).getAll())));
    const entries = docs.filter((e) => e.scope === this.scope);
    const { keep, drop } = plan_restore(entries, (kind) => this.store.kind_of(kind));
    if (drop.length) await this.#delete(drop);
    const streams = new Map(metas.map((m) => [m.id, m.stream]));
    const items = new Map(parts.map((p) => [p.part, p.items]));
    link.restore(keep.map((e) => {
      const stored = streams.get(e.id);
      if (!stored || stored.over) return e;
      const held = Array.from({ length: stored.parts }, (_, n) => items.get(part_key(e.id, n))).flat();
      return { ...e, stream: { id: stored.id, at: stored.at, end: stored.end, items: held } };
    }), this.user);
    return { restored: keep.map((e) => e.id), dropped: drop };
  }

  /**
   * Persists what `link` confirms from now on, and flushes when the page is hidden or left.
   * @param {Link} link
   */
  attach(link) {
    this.link = link;
    link.on_doc = (doc, actor) => this.mark(doc, actor);
    if (typeof globalThis.addEventListener === 'function') {
      this.on_hide = () => { if (globalThis.document?.visibilityState !== 'visible') this.#flush_unwaited(); };
      globalThis.addEventListener('pagehide', this.on_hide);
      globalThis.addEventListener('visibilitychange', this.on_hide);
    }
    return this;
  }

  /**
   * `doc` changed under `actor`: write (or delete) it with the next flush.
   * A mark with no actor supersedes one for an earlier revision of the same doc,
   * but only a mark of the cache's user replaces a removal that user confirmed.
   * @param {Doc} doc
   * @param {string|null} actor
   */
  mark(doc, actor) {
    // An action's refusal leaves the cached copy eligible for storage.
    const error_class = source_error(doc)?.class;
    const refused = error_class === 'not_found' || error_class === 'denied';
    const removal = actor === this.user && Boolean(doc.gone || doc.data === undefined || refused);
    const marked = { doc, actor, removal };
    const id = id_of(doc);
    this.#marked.set(doc, marked);
    if (actor === this.user || !this.dirty.get(id)?.removal) this.dirty.set(id, marked);
    this.timer ??= setTimeout(() => this.#flush_unwaited(), this.flush_ms);
  }

  /**
   * Writes what changed now, in one transaction; resolves when it is stored.
   * A failed write rejects and keeps its docs marked for a later flush.
   */
  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    // Taken only once an earlier write has settled, so what it failed to store is in this one.
    const written = this.flushing.then(async () => {
      const docs = [...this.dirty.values()];
      this.dirty.clear();
      if (docs.length === 0) return;
      try {
        await this.#write(docs);
      } catch (e) {
        for (const marked of docs) {
          const id = id_of(marked.doc);
          const newer = this.dirty.get(id);
          if (!newer || (marked.removal && newer.actor !== this.user)) this.dirty.set(id, marked);
        }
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

  // The entry of `doc` and its meta, without what the meta keeps of its stream.
  /**
   * @param {Doc} doc a storable one, so it has a version
   * @param {number} at
   * @returns {{entry: Entry, meta: Meta}}
   */
  #entry(doc, at) {
    const id = id_of(doc);
    const members = doc.members ? doc.members.map(({ kind, key }) => ({ kind, key })) : undefined;
    const owner = this.link?.owner_of(doc) ?? null;
    const version = /** @type {Version} */ (doc.version);
    const entry = { id, scope: this.scope, kind: doc.kind, key: doc.key, shape: shape_of(/** @type {typeof import('./doc.mjs').Doc} */ (doc.constructor)),
      owner, version: { ver_base: version.ver_base, ver_g: version.ver_g }, data: doc.data, ...(members ? { members } : {}) };
    const member_ids = members ? members.map(id_of) : [];
    // `listed` is what the member index reads: a member's id within this scope.
    const meta = { id, scope: this.scope, size: JSON.stringify(entry).length, at, member_ids, listed: member_ids.map((x) => this.#in_scope(x)) };
    return { entry, meta };
  }

  // Link.on_doc supplies the connection's confirmation for the doc's contents.
  // After each IndexedDB read, a pending write may only use its own unchanged mark.
  /** @param {MarkedDoc|undefined} marked */
  #can_write(marked) {
    return marked?.actor === this.user && this.#marked.get(marked.doc) === marked && this.link?.actor === this.user;
  }

  /**
   * @param {MarkedDoc[]} docs
   * @returns {Promise<void>}
   */
  async #write(docs, retry = true) {
    // Only a link whose actor is this cache's user puts under its scope: not
    // another user's connection, one with no welcome yet, or no link. A removal
    // its user confirmed is carried out whoever the link's actor is by now.
    if (this.link?.actor !== this.user) docs = docs.filter((marked) => marked.removal);
    if (docs.length === 0) return;
    const at = Date.now();
    const tx = this.db.transaction(STORES, 'readwrite');
    const ended = finished(tx);
    const store = tx.objectStore('docs');
    const meta = tx.objectStore('meta');
    /** @type {Set<string>} */
    const dropped = new Set();
    // The members stored with an entry of this scope.
    /** @param {Meta|undefined} before */
    const members_in = (before) => (before?.scope === this.scope ? before.member_ids : []);
    // Writes `doc` over the entry whose meta is `before`; what it no longer lists is dropped.
    /** @param {Doc} doc @param {Meta|undefined} before */
    const put = (doc, before) => {
      const { entry, meta: m } = this.#entry(doc, at);
      // Another scope's parts are replaced, never added to.
      if (before && before.scope !== this.scope) remove_parts(tx, m.id, before.stream);
      const stored = before?.scope === this.scope ? before.stream : undefined;
      const stream = put_stream(tx, { id: m.id, stream: doc.stream, stored, room: this.max_bytes - m.size });
      store.put(entry);
      meta.put(stream ? { ...m, size: m.size + (stream.size ?? 0), stream } : m);
      for (const x of members_in(before)) if (!m.member_ids.includes(x)) dropped.add(x);
    };
    try {
      for (const marked of docs) {
        const { doc } = marked;
        const id = id_of(doc);
        const before = await done(meta.get(id));
        if (!marked.removal && !this.#can_write(marked)) continue;
        if (marked.removal || doc.gone || doc.data === undefined) {
          // Another scope's entry is not this user's to remove.
          if (before?.scope !== this.scope) continue;
          remove_entry(tx, id, before);
          for (const m of members_in(before)) dropped.add(m);
          continue;
        }
        if (storable(doc)) put(doc, before);
      }
      // A member its collection dropped goes unless another stored collection
      // lists it or a reader in this tab holds it live. A held member may be
      // rewritten only under the actor that confirmed it.
      // What a deleted or rewritten member no longer lists is dropped in turn; an
      // id leaves the set when visited, so a later drop visits it again.
      for (const id of dropped) {
        dropped.delete(id);
        const listed = await done(meta.index('member').count(this.#in_scope(id)));
        if (listed) continue;
        const before = await done(meta.get(id));
        const doc = this.store.docs.get(doc_id(ref_of(id)));
        if (doc && this.link?.holding(doc).holds && storable(doc)) {
          if (this.#can_write(this.#marked.get(doc))) put(doc, before);
          continue;
        }
        if (before?.scope !== this.scope) continue;
        remove_entry(tx, id, before);
        for (const x of members_in(before)) dropped.add(x);
      }
      const metas = (await done(meta.getAll())).filter((m) => m.scope === this.scope);
      const evict = plan_evict(metas, this.max_bytes, this.tier);
      const by_id = new Map(metas.map((m) => [m.id, m]));
      for (const id of evict) remove_entry(tx, id, by_id.get(id));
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

  /** @param {string} id */
  #in_scope(id) { return `${this.scope}\n${id}`; }

  /** @param {string[]} ids */
  async #delete(ids) {
    const tx = this.db.transaction(STORES, 'readwrite');
    const ended = finished(tx);
    for (const id of ids) remove_entry(tx, id, await done(tx.objectStore('meta').get(id)));
    await ended;
  }

  async #drop_other_scopes() {
    const tx = this.db.transaction(STORES, 'readwrite');
    const ended = finished(tx);
    const metas = await done(tx.objectStore('meta').getAll());
    const docs = await done(tx.objectStore('docs').getAllKeys());
    const parts = await done(tx.objectStore('stream').getAllKeys());
    const mine = new Set(metas.filter((m) => m.scope === this.scope).map((m) => m.id));
    for (const m of metas) if (m.scope !== this.scope) tx.objectStore('meta').delete(m.id);
    for (const id of docs) if (!mine.has(id)) tx.objectStore('docs').delete(id);
    for (const key of parts) if (!mine.has(part_owner(/** @type {string} */ (key)))) tx.objectStore('stream').delete(key);
    await ended;
  }
}
