// Entries are kept as long as the store, so tracing is for diagnosis and tests.
//
// @tt-about gad-doc
import { world } from './engine.mjs';

/** @typedef {import('./doc.mjs').Doc} Doc */
/** @typedef {import('./store.mjs').Store} Store */

/**
 * Why a reader runs: `reason`, and for a `change` the doc written (`from`, as
 * `kind#key`) and its key (`field`). `draw` numbers the host's draw.
 * @typedef {{reason: string, draw?: number, from?: string, field?: string}} Cause
 */
/**
 * A track handle, as far as the trace reads it.
 * @typedef {{name: string, connected: boolean, recorder: object | null, watches: Map<Doc, unknown>}} Handle
 */
/**
 * A reader that runs. `handle` is set for a host's draw, `host` for a followed
 * value: the name of the host that started it.
 * @typedef {{path: readonly string[], cause: Cause | null, handle?: Handle, host?: string | null}} Frame
 */
/**
 * One life of a subscription; `Store.subscriptions()` in `gad/store.mjs` says what
 * the fields hold. Times are ms since the trace was made, null until they happen.
 * @typedef {object} Entry
 * @property {Doc} doc
 * @property {string} id
 * @property {'request' | 'pushed'} origin
 * @property {string | null} host
 * @property {readonly string[] | null} path
 * @property {Cause | null} cause
 * @property {string | null} after
 * @property {number | null} round
 * @property {number | null} read
 * @property {number | null} sent
 * @property {number | null} data
 * @property {number | null} released
 */
/**
 * What follows one prepared or latched value.
 * @typedef {object} Follower
 * @property {readonly string[]} path
 * @property {Cause | null} cause
 * @property {<T>(fn: () => T) => T} run
 * @property {(repeater: object) => void} keep_reads
 */
/** @typedef {{what: 'view' | 'idle' | 'grace' | 'link' | 'release-pending' | 'observer', count?: number}} Hold */

/** True once any trace exists: until then no reader is followed. */
export let traced = false;

// The reader that runs now, or null outside any.
/** @type {Frame | null} */
let current = null;

/** Internal to Gad's modules. The reader that runs now. */
export const frame = () => current;

/**
 * Internal to Gad's modules. Run `fn` as the reader `next`.
 * @template T
 * @param {Frame} next
 * @param {() => T} fn
 * @returns {T}
 */
export function run_as_reader(next, fn) {
  const outer = current;
  current = next;
  try { return fn(); } finally { current = outer; }
}

const now = () => globalThis.performance?.now() ?? Date.now();
/** @type {(doc: Doc) => string} */
const id_of = (doc) => world.withoutRecording(() => doc.id);
/** @type {(reader: Frame | null) => string | null} */
const host_of = (reader) => reader?.handle?.name ?? reader?.host ?? null;
// The docs a recorder holds: those whose `doc_db` it read, which is what keeps a subscription.
/** @type {(recorder: object) => Doc[]} */
const held_by = (recorder) => world.sourcesOf(recorder).filter(({ key }) => key === 'doc_db').map(({ object }) => object);

/** Internal to Gad's modules. What one store records; `gad/store.mjs`, `gad/doc.mjs`, `link.mjs` and `track.mjs` report to it. */
export class Trace {
  constructor() {
    traced = true;
    this.start = now();
    /** @type {Entry[]} */
    this.entries = [];
    /** @type {Map<string, Entry>} The entry of the subscription that lives now, by doc id. */
    this.live_entries = new Map();
    /** @type {Set<Handle>} the track handles that read a doc of this store */
    this.hosts = new Set();
    /**
     * For each doc, the number of the last change to each of its keys. A key is
     * the `$name` of a value, or '' for the doc's state.
     * @type {WeakMap<Doc, Map<string, number>>}
     */
    this.changes = new WeakMap();
    this.change_count = 0;
  }

  /**
   * A hold, a `sub` or a push of `doc`: its entry, made now when none lives.
   * @param {Doc} doc
   * @returns {Entry}
   */
  hold(doc) {
    const id = id_of(doc);
    let entry = this.live_entries.get(id);
    if (entry === undefined) {
      entry = { doc, id, origin: 'request', host: null, path: null, cause: null, after: null, round: null, read: null, sent: null, data: null, released: null };
      this.live_entries.set(id, entry);
      this.entries.push(entry);
    }
    return entry;
  }

  /** @param {Doc} doc */
  sent(doc) { this.hold(doc).sent ??= this.#time(); }

  /** @param {Doc} doc */
  pushed(doc) {
    const entry = this.hold(doc);
    if (entry.sent === null) entry.origin = 'pushed';
  }

  /** @param {Doc} doc */
  data_arrived(doc) {
    const entry = this.live_entries.get(id_of(doc));
    if (entry) entry.data ??= this.#time();
  }

  /** @param {Doc} doc */
  released(doc) {
    const id = id_of(doc);
    const entry = this.live_entries.get(id);
    if (entry === undefined) return;
    entry.released = this.#time();
    this.live_entries.delete(id);
  }

  /**
   * A read of `doc` by `reader` (the one running by default); the first one is kept.
   * @param {Doc} doc
   * @param {Frame | null} [reader]
   */
  read(doc, reader = current) {
    if (reader?.handle) this.hosts.add(reader.handle);
    const entry = this.live_entries.get(id_of(doc));
    if (entry === undefined || entry.path !== null) return;

    entry.path = Object.freeze([...(reader?.path ?? []), entry.id]);
    entry.host = host_of(reader);
    entry.cause = reader?.cause ?? null;

    const before = this.live_entries.get(entry.cause?.from);
    const follows = before !== undefined && before !== entry;
    entry.after = follows ? before.id : null;
    entry.round = follows ? (before.round ?? 0) + 1 : 1;
    entry.read = this.#time();
  }

  /**
   * `doc` changed: what a prepared value's rerun is put down to.
   * @param {Doc} doc
   * @param {string} [key] `$name` of the prepared or latched value written, or '' for the doc's state
   */
  changed(doc, key = '') {
    let keys = this.changes.get(doc);
    if (keys === undefined) this.changes.set(doc, keys = new Map());
    keys.set(key, ++this.change_count);
  }

  /**
   * Follow one prepared or latched value named `label`: call `run(fn)` around
   * each of its runs and `keep_reads(repeater)` after each. The first run takes
   * the cause of the reader that started the value. A rerun counts only changes
   * made after the previous run ended, so a run's own writes and the values it
   * started are never its cause.
   * @param {string} label
   * @returns {Follower}
   */
  follow(label) {
    const path = Object.freeze([...(current?.path ?? []), label]);
    let cause = current?.cause ?? null;
    const host = host_of(current);
    /** @type {{object: object, key: string | symbol | null}[] | null} */
    let reads = null;
    // The number of the last change when the latest run ended.
    let seen_change = 0;
    return {
      path,
      get cause() { return cause; },
      run: (fn) => {
        if (reads !== null) cause = this.#rerun_cause(reads, seen_change);
        try { return run_as_reader({ path, cause, host }, fn); } finally { seen_change = this.change_count; }
      },
      keep_reads: (repeater) => { reads = world.sourcesOf(repeater); },
    };
  }

  /**
   * The cause of a rerun of a value that read `reads`: the doc changed last since
   * change number `seen_change`. A read of `$name` is of that value alone, a read
   * of another property is of the doc's state.
   * @param {{object: object, key: string | symbol | null}[]} reads
   * @param {number} seen_change
   * @returns {Cause}
   */
  #rerun_cause(reads, seen_change) {
    /** @type {Doc | null} */
    let last = null;
    let latest = seen_change;
    for (const { object, key } of reads) {
      if (typeof key !== 'string') continue;
      // Only `changed` fills the map, with docs: any other source is not found in it.
      const doc = /** @type {Doc} */ (object);
      const number = this.changes.get(doc)?.get(key.startsWith('$') ? key : '') ?? 0;
      if (number > latest) { latest = number; last = doc; }
    }

    return Object.freeze(last === null ? { reason: 'change' } : { reason: 'change', from: id_of(last) });
  }

  #time() { return now() - this.start; }

  /**
   * The entries as plain data, read without recording: no hold is taken and nothing is subscribed.
   * @param {Store} store
   */
  snapshot(store) {
    return world.withoutRecording(() => {
      const readers = this.#readers(store);
      return this.entries.map(({ doc, ...entry }) => {
        const live = entry.released === null;
        const found = (live && readers.get(doc)) || [];
        return {
          ...entry,
          path: entry.path && [...entry.path],
          cause: entry.cause && { ...entry.cause },
          readers: found.map((path) => ({ path: [...path] })),
          holds: live ? holds_of(store, doc, found.length > 0) : [],
        };
      });
    });
  }

  /**
   * For each doc, the paths of the readers that hold it now.
   * @param {Store} store
   */
  #readers(store) {
    /** @type {Map<Doc, (readonly string[])[]>} */
    const readers = new Map();
    /** @type {(docs: Doc[], path: readonly string[]) => void} */
    const add = (docs, path) => {
      for (const doc of new Set(docs)) {
        if (!readers.has(doc)) readers.set(doc, []);
        readers.get(doc).push(path);
      }
    };

    for (const handle of this.hosts) {
      if (!handle.connected) continue;
      // The state watches read `doc_db` of every doc the draw read, so they hold what the draw alone would not.
      add([...(handle.recorder ? held_by(handle.recorder) : []), ...handle.watches.keys()], [handle.name]);
    }
    for (const { repeater, path } of store.prepared_readers()) add(held_by(repeater), path);

    return readers;
  }
}

/**
 * Why `doc` is subscribed besides the readers the trace names.
 * @param {Store} store
 * @param {Doc} doc
 * @param {boolean} has_reader
 * @returns {Hold[]}
 */
function holds_of(store, doc, has_reader) {
  const { views, held, checking } = store.holds(doc);
  const link = store.source?.holding?.(doc);
  /** @type {Hold[]} */
  const holds = [];
  if (views) holds.push({ what: 'view', count: views });
  if (store.idle.has(doc)) holds.push({ what: 'idle' });
  if (link?.grace) holds.push({ what: 'grace' });
  const extra_link_holds = link ? link.holds - views - (held ? 1 : 0) : 0;
  if (extra_link_holds > 0) holds.push({ what: 'link', count: extra_link_holds });
  if (checking) holds.push({ what: 'release-pending' });
  if (!has_reader && world.hasObservers(doc, 'doc_db')) holds.push({ what: 'observer' });
  return holds;
}
