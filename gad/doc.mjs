// The doc: one engine observable per (kind, key), `observable(new Kind(key))`,
// holding Gad's three versions of its data and the facts its state is derived
// from, with the kind's computed and prepared values and its relations on the
// same object. The store makes each doc once, subscribes it while it is
// observed and releases it when nothing is. guide/stack.html shows where the
// doc and the store sit among Gad's parts; guide/01-doc-and-draw.html and
// guide/04-waiting-for-data.html show them running.
//
// @tt-about gad-doc
import { world, deep_freeze, reads_of, detached, recording } from './engine.mjs';
import { Trace, traced, frame, within } from './trace.mjs';
import { DOC_FIELDS, UPDATING_AFTER_MS, merge_patch, relation_keys } from './wire.mjs';

const { observable, transaction, untrackedMeta } = world;

export { UPDATING_AFTER_MS };

/** The doc states in precedence order: a doc's `state` is the first of them that holds. */
export const STATES = Object.freeze(/** @type {const} */ (['missing', 'deleted', 'deleting', 'unavailable', 'initiating',
  'loading', 'locked', 'flux', 'updating', 'changed', 'normal']));

/**
 * How long an action waits for its answer before its job is marked `late`, and
 * for the read that shows an answered change before that reports (ms).
 */
export const ACTION_DEADLINE_MS = 30_000;

/**
 * How many docs a store holds before it warns, unless the store sets its own
 * `ceiling`. It is a warning of a runaway (a recursive derivation, a loop
 * asking for new keys). The store only warns: it refuses no doc.
 */
export const DOC_CEILING = 10_000;

/**
 * How long a store keeps the subscription of a doc nothing uses any more (ms),
 * counted from when its last observer went. `idle_ms: 0` releases it after the
 * draw flush.
 */
export const IDLE_MS = 10 * 60_000;

/** The classes of a doc's `error`. */
export const ERROR_CLASSES = Object.freeze(/** @type {const} */ (['not_found', 'denied', 'transient', 'internal']));

/** @typedef {(typeof ERROR_CLASSES)[number]} ErrorClass */
/** @typedef {{readonly class: ErrorClass, readonly why: string, readonly from?: 'action'}} DocError */
/** @typedef {{readonly ver_base: string, readonly ver_g: number}} Version */
/** @typedef {{kind: 'delete'|'update', label: string, deadline: number|null, late?: boolean}} Job */
/** @typedef {{readonly id: string, readonly at: number, readonly end: number, readonly items: readonly unknown[], readonly more: boolean}} Stream */
/** @typedef {{stream: string, at: number, end: number, items: unknown[], more?: boolean}} Append */
/** @typedef {Error & {provenance: string[]}} TracedError */
/** @typedef {(typeof STATES)[number]} DocState */
/** @typedef {{kind: string, key: string}} Ref */
/** @typedef {{kind: string, many?: boolean, push?: boolean, ancestor?: boolean}} RelationSpec */
/** @typedef {{readonly kind: string, readonly many: boolean, readonly push: boolean, readonly ancestor: boolean}} Relation */
/** @typedef {(doc: Doc, name: string, params: Record<string, unknown>, options: {version: Version|null, signal?: AbortSignal}) => Promise<{result?: unknown, versions?: Version[]}|undefined>} Method */
/** @typedef {{kind?: Job['kind'], label?: string, deadline?: number, staged?: object, via?: Method, queue?: boolean}} ActionOptions */
/**
 * @typedef {{sub(doc: Doc, options?: {push_members?: boolean}): void, unsub(doc: Doc, options?: {push_members?: boolean}): void,
 *   method?: Method, settled?(doc: Doc, versions: Version[], options: {outside: boolean}): boolean|undefined, read?(doc: Doc): void}} Source
 */
/**
 * @typedef {{handle: ReturnType<typeof detached>|null, checking: boolean, latched: boolean,
 *   follow?: ReturnType<Trace['follow']>}} PreparedEntry
 */
/**
 * @typedef {{store: Store, local: boolean, timer: ReturnType<typeof setTimeout>|null, held: boolean, checking: boolean,
 *   views?: number, prepared: Map<string, PreparedEntry>, queue: Promise<unknown>, answered: Map<string, () => void>,
 *   surprises: Set<string>}} Book
 */
/**
 * What `set_facts` writes.
 * @typedef {{cached?: boolean, handover?: boolean, live?: boolean, subscribed?: boolean, deriving?: boolean,
 *   error?: DocError|null, lock?: {why?: string}|null, not_live?: {why?: string}|null, unreachable?: {why?: string}|null,
 *   flux?: Readonly<Record<string, {by: string, value: unknown}>>, viewers?: readonly string[],
 *   jobs?: Readonly<Record<string, Readonly<Job>>>, held?: {why?: string, of?: string}|null, tentative?: boolean}} Facts
 */
/**
 * What a source sends for a doc (`Store.apply`).
 * @typedef {{data?: unknown, patch?: unknown, gone?: boolean, version?: Version, by?: string, cached?: boolean,
 *   members?: Ref[], append?: Append, rewind?: number, stream?: null}} Change
 */
/** @typedef {{docs: number, observed: number, idle: number, stale: number, states: Partial<Record<DocState|'failed', number>>}} KindStats */
/** @typedef {{reads: number, errors: number}} ComputedCounts */
/** @typedef {{starts: number, runs: number, errors: number, teardowns: number}} PreparedCounts */
/**
 * @typedef {{docs: number, ceiling: number, locals: number, observed: number, idle: number, max_idle: number,
 *   kinds: Record<string, KindStats>, hits: Record<string, number>, computed: Record<string, ComputedCounts>,
 *   prepared: Record<string, PreparedCounts>, pending_checks: number, warning?: string}} Stats
 */

// What a doc's error of each class does, unless an action made it: `state` is the doc's state,
// `locks` locks the doc and is not reported as a failed read; `retry` may be retried.
/** @type {Readonly<Record<ErrorClass, {state?: DocState, locks?: true, retry?: true}>>} */
const ERROR_POLICY = Object.freeze({
  not_found: { state: 'missing' },
  denied: { locks: true },
  transient: { retry: true },
  internal: {},
});

/**
 * A doc error `{class, why}`, deep-frozen; `from: 'action'` marks an action's own failure.
 * @param {ErrorClass} error_class
 * @param {string} why
 * @param {'action'} [from]
 * @returns {DocError}
 */
export function gad_error(error_class, why, from) {
  if (!ERROR_CLASSES.includes(error_class)) throw new TypeError(`unknown error class ${error_class}`);
  return deep_freeze(from === undefined ? { class: error_class, why } : { class: error_class, why, from });
}

/**
 * Whether an error may be retried: only a `transient` one.
 * @param {DocError|null|undefined} error
 */
export const retryable = (error) => ERROR_POLICY[error?.class]?.retry === true;

/** The empty value of a doc's object fields, such as `flux`. */
export const EMPTY = Object.freeze({});
/** The empty value of a doc's `viewers`. @type {readonly string[]} */
export const NO_VIEWERS = Object.freeze([]);

// The longest delay `setTimeout` takes: a longer one fires at once.
export const MAX_TIMER_MS = 2 ** 31 - 1;

// What Gad keeps per observable that no reader may depend on lives in the engine's
// untracked record, under the one name `gad`: a property on the observable,
// Symbol-keyed or not, would rerun its readers, and the record sits beside it.
// It throws for an object that is not observable.
/** @type {(object: object) => Partial<Book>} */
export const gad_of = (object) => (untrackedMeta(object).gad ??= {});
// A doc's book, the store's part of that record: its store, whether it is local,
// its delay timer, whether the source holds it (`held`), whether a release check
// is queued, and its prepared values. Undefined for a doc no store made.
/** @type {(doc: Doc) => Book|undefined} */
const book_of = (doc) => {
  const record = untrackedMeta(doc).gad;
  return record?.store === undefined ? undefined : record;
};
// Whether the doc is subscribed and not among the unused ones: a read of it has nothing to do.
/** @type {(doc: Doc, book: Book) => boolean} */
const in_use = (doc, book) => book.held && !book.store.idle.has(doc);
// A draw or a computed value reads `doc`: it is subscribed when it is not already.
/** @type {(doc: Doc) => void} */
const read_in_use = (doc) => {
  if (!recording() || inspecting) return;
  const book = book_of(doc); // not `doc.store`, which is recorded and costs a read of its own
  if (book !== undefined && !in_use(doc, book)) book.store.watched(doc);
};
// The stored data, read so that the reader holds the doc: subscribed now, and kept while its `doc_db` is observed.
/** @type {(doc: Doc) => unknown} */
const read_held = (doc) => {
  read_in_use(doc);
  return doc.doc_db;
};
// `queue` chains the doc's queued actions (`save()`, `{queue: true}`), each sent once the
// queued one before it settled; an action without `queue` is sent at once;
// `answered` holds, per job, what settles it on the next applied version.
// `surprises` holds the version keys of the surprises since the doc was last acknowledged, and
// `UNVERSIONED` when one had no version.
/** @type {(store: Store, local: boolean) => Book} */
const new_book = (store, local) => ({ store, local, timer: null, held: false, checking: false, prepared: new Map(),
  queue: Promise.resolve(), answered: new Map(), surprises: new Set() });

/** @type {(entry?: {latched?: boolean, follow?: PreparedEntry['follow']}) => PreparedEntry} */
const new_entry = ({ latched = false, follow } = {}) => ({ handle: null, checking: false, latched, follow });

// The field of a doc that holds its prepared or latched value `name`, and the
// name such a field holds the value of, or null for any other field.
/** @type {(name: string) => string} */
const prepared_key = (name) => `$${name}`;
/** @type {(key: string|symbol|null) => string|null} */
const prepared_name = (key) => (typeof key === 'string' && key.startsWith('$') ? key.slice(1) : null);

/** How many answered action versions a store remembers, to tell an own change from a surprise. */
export const ANSWERED_KEPT = 256;

// A version's key for matching: a doc's version carries no owner, and a `ver_base` names one
// run of one owner.
/** @type {(version: Version) => string} */
const version_key = (version) => `${version.ver_base}:${version.ver_g}`;
// Stands in a book's `surprises` for each surprise without a version. No version key is without a colon.
const UNVERSIONED = 'unversioned';

// Library base classes whose own names a kind may not take: Doc's, and Collection's.
/** @type {Set<Doc>} */
const base_prototypes = new Set();

/**
 * Register a library base class whose prototype's names kinds may not shadow (collection.mjs).
 * @param {typeof Doc} Base
 */
export function reserve_names(Base) { base_prototypes.add(Base.prototype); }

// Counters for stats(), by kind and then by value name: plain, never observed.
/** @type {Map<string, Map<string, ComputedCounts>>} */
const computed_counts = new Map();
/** @type {Map<string, Map<string, PreparedCounts>>} */
const prepared_counts = new Map();

// Release and teardown checks queued in every store: what track's settled() waits for.
let all_checks = 0;

/** How many release and teardown checks are queued, in all stores, and not yet run. */
export const checks_pending = () => all_checks;

// A prepared value that threw holds one of these in its `$name`: the error,
// with this value's name appended to its provenance.
class Failed {
  /** @param {TracedError} error */
  constructor(error) { this.error = error; Object.freeze(this); }
}

// Rethrow a stored failure as a fresh object that inherits from it, with its own
// copy of the path, so whoever appends to it leaves the stored one as it is.
/**
 * @param {TracedError} error
 * @returns {never}
 */
function rethrow(error) {
  const copy = Object.create(error);
  copy.provenance = [...error.provenance];
  throw copy;
}

// `kind#key.name`, read without recording: forming a value's name inside its reader
// must not make the doc's `key` an input of that reader.
/** @type {(doc: Doc, name: string) => string} */
const label_of = (doc, name) => world.withoutRecording(() => `${doc.id}.${name}`);

// What `thrown` is rethrown as: a fresh object that inherits from it, its path with `label` added.
// `thrown` itself is never written: a function may throw one shared Error time after time.
/**
 * @param {unknown} thrown
 * @param {{label: string}} at
 * @returns {TracedError}
 */
function with_provenance(thrown, { label }) {
  const error = thrown instanceof Error ? thrown : new Error(String(thrown));
  const passed = /** @type {Partial<TracedError>} */ (error).provenance;
  const provenance = Array.isArray(passed) ? [...passed, label] : [label];
  const own = { provenance: { value: provenance, enumerable: true, writable: true, configurable: true } };
  // A DOMException's getters throw for any receiver but itself, so the fresh object carries their values.
  if (error instanceof DOMException) {
    for (const key of ['name', 'message', 'code']) own[key] = { value: error[key], writable: true, configurable: true };
  }
  return Object.create(error, own);
}

// A doc's stream after `append` (`{stream, at, end, items, more?}`, wire rule 19): its items added
// when it continues the held one, at the held `end` of the same stream, and held from `at` otherwise.
// With `rewind`, the held stream first goes back to that many items, ending at the append's `at`:
// the answer to a resume brings again what the doc took since it sent its offset.
// Only the new items are frozen: the held ones already are.
/**
 * @param {Stream|null} held
 * @param {Append} append
 * @param {number} [rewind]
 * @returns {Stream}
 */
function stream_after(held, append, rewind) {
  const items = deep_freeze(append.items);
  if (rewind !== undefined && held !== null && held.id === append.stream) {
    held = { ...held, end: append.at, items: held.items.slice(0, rewind) };
  }
  const continues = held !== null && held.id === append.stream && held.end === append.at;
  return Object.freeze({
    id: append.stream, at: continues ? held.at : append.at, end: append.end,
    items: continues ? Object.freeze([...held.items, ...items]) : items, more: append.more === true,
  });
}

/**
 * Whether a doc holds data that is live and not from a cache: what a latch may take.
 * A reader of the answer holds the doc while it waits.
 * @param {Doc} doc
 */
export const fresh = (doc) => {
  if (doc instanceof Doc && !has_no_source(doc)) read_held(doc);
  return doc.live && !doc.cached && doc.data !== undefined;
};

/**
 * The id a store keys its docs by, `kind#key`.
 * @param {Ref} ref
 */
export const doc_id = ({ kind, key }) => `${kind}#${key}`;

/**
 * The base class of every kind. A kind sets `static kind` and may set
 * `static computed`, `static prepared` and `static relations`.
 */
export class Doc {
  static kind = 'doc';
  /** @type {Record<string, (this: Doc) => unknown>} */
  static computed = {};
  /** @type {Record<string, (this: Doc) => unknown>} */
  static prepared = {};
  /** @type {Record<string, RelationSpec>} */
  static relations = {};

  /** @param {string} key */
  constructor(key) {
    // The stored fields, own properties: the only reactive state of a doc.
    this.key = key;
    /** @type {unknown} */
    this.doc_db = undefined;
    /** @type {unknown} */
    this.doc_old = undefined;
    /** @type {Version|null} */
    this.old_version = null;
    /** @type {Readonly<Record<string, unknown>>|undefined} */
    this.doc_new = undefined;
    this.acknowledged = false;
    /** @type {Version|null} */
    this.version = null;
    this.live = false;
    this.subscribed = false;
    this.cached = false;
    // `cached` because a hub that said it was stopping closed the doc's connection: the one
    // `cached` whose busy mark waits for the delay. False again once the doc is confirmed.
    this.handover = false;
    this.waited = false;
    this.deriving = false;
    /** @type {DocError|null} */
    this.error = null;
    /** @type {Readonly<Record<string, Readonly<Job>>>} */
    this.jobs = EMPTY;
    /** @type {Readonly<Record<string, {by: string, value: unknown}>>} */
    this.flux = EMPTY;
    /** @type {readonly string[]} */
    this.viewers = NO_VIEWERS;
    /** @type {{why?: string}|null} */
    this.lock = null;
    /** @type {{why?: string}|null} */
    this.not_live = null;
    // `{why}` while the hub says it cannot reach the doc's owner (wire rule 21), else null.
    /** @type {{why?: string}|null} */
    this.unreachable = null;
    /** @type {{why?: string, of?: string}|null} */
    this.held = null;
    /** Whether the source only reserved this doc for this tab: a tentative doc, not stored until an action adds it. */
    this.tentative = false;
    this.gone = false;
    // What the doc holds of its append stream (wire rule 19), or null: `{id, at, end, items, more}`, frozen.
    /** @type {Stream|null} */
    this.stream = null;
  }

  /** Whether this kind's `data` is itself computed: a derived doc, with no source. */
  static get derived() {
    for (let k = this; k && k !== Doc; k = Object.getPrototypeOf(k)) {
      if (Object.hasOwn(k, 'computed') && Object.hasOwn(k.computed, 'data')) return true;
    }
    return false;
  }

  /** @returns {string} */
  get kind() { return /** @type {typeof Doc} */ (this.constructor).kind; }
  get store() { return book_of(this)?.store; }
  /** `kind#key`, as provenance and repeater names write it. */
  get id() { return doc_id(this); }

  /**
   * The latest version the source sent, deep-frozen: what is shown as data.
   * Reading it in a draw or a computed value subscribes the doc, as reading its
   * state does, however the reader came by it: a doc kept in a variable may
   * have been released since.
   */
  get data() { return read_held(this); }

  /** A reason this doc's kind locks it, or `''`. A kind overrides it. */
  get kind_lock() { return ''; }

  /** Why the doc is locked, or `''`: its own `lock`, its kind's rule, a `denied` error. */
  get lock_reason() {
    if (this.lock) return this.lock.why || 'locked';
    const kind_lock = this.kind_lock;
    if (kind_lock) return kind_lock;
    const error = this.error;
    if (error && error.from !== 'action' && ERROR_POLICY[error.class]?.locks) return error.why || error.class;
    return '';
  }

  /**
   * Held data that is not live or is in error: a flag beside the state. A doc
   * its source says it cannot keep live (`not_live`), or whose owner the hub
   * cannot reach (`unreachable`), is not live, whatever the link says.
   */
  get stale() { return this.stale_reason !== ''; }

  /** Why the held data is stale, or `''`: an unreachable owner, the source's `not_live`, a source error, no live subscription. */
  get stale_reason() {
    if (has_no_source(this)) return '';
    if (this.doc_db === undefined) return '';
    if (this.unreachable) return this.unreachable.why || 'source unreachable';
    if (this.not_live) return this.not_live.why || 'not live';
    const error = this.error;
    if (error !== null && error.from !== 'action') return error.why || error.class;
    if (!this.live) return 'not live';
    return '';
  }

  /**
   * Whether to show the doc as stale: `stale`, except inside the delay of an
   * announced hub restart (`handover`), which shows nothing. Gating reads `stale`.
   */
  get shown_stale() { return this.stale && !(this.handover && !this.waited); }

  /** The doc's state, derived from its facts: the first of `STATES` that holds. */
  get state() { return derive_state(this, false); }

  /**
   * The state to show: `state`, except that a load shows only once it has run
   * `UPDATING_AFTER_MS`: a derived doc's once no doc its data waits for is still
   * inside that delay, a local doc's counted from when it was made. Jobs, `cached` and a
   * source's `deriving` show at once, but for a `cached` that an announced
   * hub restart left (`handover`), which waits the same delay: a restart
   * shorter than it shows nothing. Gating reads the facts, never this.
   */
  get shown_state() { return derive_state(this, !this.waited); }

  /** Whether the doc holds a first version of anything a source sends it. */
  has_data() { return this.doc_db !== undefined; }

  /** Whether `apply` may give this doc a membership: a collection's may. */
  get takes_members() { return false; }

  /** Whether the membership differs from the accepted one. A doc has none. */
  membership_changed() { return false; }

  /**
   * Called by `store.apply` in its transaction with a change's `members`, `undefined`
   * when it has none. A doc has no membership to take.
   * @param {readonly Ref[]|undefined} members
   * @param {{surprise: boolean, was_acknowledged: boolean}} flags
   */
  apply_members(members, flags) {}

  /** Called by `store.apply` in its transaction, once the change is written: a collection publishes its facts. */
  update_range_metadata() {}

  /** Accept the latest version: `changed` ends, and later versions move `doc_old` again. */
  acknowledge() {
    book_of(this)?.store.forget_surprises(this);
    transaction(() => {
      this.acknowledged = true;
      report_change(this);
    });
  }

  /**
   * Stage a local change in `doc_new`, merged over what is already staged; never
   * shown as data. It holds only the staged fields, so a save writes no other.
   * @param {Record<string, unknown>} patch
   */
  stage(patch) {
    transaction(() => {
      this.doc_new = Object.freeze({ ...this.doc_new, ...deep_freeze(patch) });
      report_change(this);
    });
  }

  /** Drop the staged change. */
  unstage() {
    transaction(() => {
      this.doc_new = undefined;
      report_change(this);
    });
  }

  /**
   * Ask the source to run action `name` with `params`, as a job on this doc:
   * `{kind, label, deadline}`, kind `delete` for the action `delete`, else
   * `update`. The job shows at once, and the action carries the doc's version
   * as it is when sent (`save()` carries the accepted one). It resolves with the
   * answer's `result` once settled, and rejects with the action's error. A
   * `params.dry_run` is no job: sent at once, its body is its caller's alone.
   * `options.via(doc, name, params, {version, signal})` sends this one action
   * by another path than the source's `method`, an HTTP POST for one; it
   * resolves `{result, versions}` or throws `{class, why}` as `method` does,
   * and the job then waits until the doc holds the version the answer names.
   * `options.queue` sends it only once the doc's earlier queued actions have
   * settled, so it carries the version they produced; without it the action is
   * sent at once, beside any still pending. `save()` always queues.
   * Refused while `can_act(this)` gives a reason, and on a derived or local doc.
   * @param {string} name
   * @param {Record<string, unknown>} [params]
   * @param {ActionOptions} [options]
   * @returns {Promise<unknown>}
   */
  action(name, params = {}, options = {}) {
    if (has_no_source(this)) {
      const which = this.constructor.derived ? 'derived' : 'local';
      return Promise.reject(new Error(`${this.id}: a ${which} doc has no source and refuses action ${name}`));
    }
    const reason = world.withoutRecording(() => can_act(this));
    if (reason) return Promise.reject(Object.assign(new Error(`${this.id}: ${reason}`), { reason }));
    return this.store.act(this, name, { ...options, params });
  }

  /**
   * Send the staged `doc_new` as action `name`'s params. `doc_new` stays
   * staged, never shown, until the job settles; then it is dropped if nothing
   * was staged since, and kept on a failure for a retry. It carries the version
   * the tab accepted: `old_version` while the doc is unacknowledged.
   * @param {string} [name]
   * @param {ActionOptions} [options]
   * @returns {Promise<unknown>}
   */
  save(name = 'set', options = {}) {
    const staged = this.doc_new;
    if (staged === undefined) return Promise.reject(new Error(`${this.id}: nothing staged to save`));
    return this.action(name, staged, { ...options, staged, queue: true });
  }

  /**
   * A prepared value: started on first read as a detached repeater named
   * `kind#key.name` that writes `this['$' + name]`, its result deep-frozen so
   * an equal one notifies no reader. Torn down after the draw flush once
   * nothing reads it. A throw is stored and rethrown on each read with
   * `kind#key.name` on its provenance; the doc's other values keep working.
   * Put an argument in the name (`label:arg`): each is a value of its own.
   * @template T
   * @param {string} name
   * @param {(this: Doc) => T} fn
   * @returns {T|undefined}
   */
  prepared(name, fn) {
    const book = book_of(this);
    if (book === undefined) return fn.call(this);
    const doc = this;
    return started_value(this, name, ({ label }) => {
      const counts = prepared_counts_of({ kind: this.kind, name });
      counts.starts++;
      return () => {
        counts.runs++;
        let value;
        try { value = deep_freeze(fn.call(doc)); } catch (thrown) {
          counts.errors++;
          value = new Failed(with_provenance(thrown, { label }));
        }
        const { trace } = book.store;
        const key = prepared_key(name);
        const stored = () => world.withoutRecording(() => doc[key]);
        const before = trace && stored();
        doc[key] = value;
        // The engine keeps what is there when the new value is equal, and wakes no reader.
        if (trace && !Object.is(stored(), before)) trace.changed(doc, key);
      };
    });
  }

  /**
   * A latched value: `fn`'s first result other than `undefined` while this doc
   * is live and uncached, held until `latch_set` replaces it, whether or not
   * anything still reads it. An `fn` that reads other docs returns `undefined`
   * until they are `fresh`. Written from its own detached repeater, never from
   * the reader's recording; it stops once it has latched.
   * @template T
   * @param {string} name
   * @param {(this: Doc) => T|undefined} fn
   * @returns {T|undefined}
   */
  latch(name, fn) {
    const book = book_of(this);
    if (book === undefined) return undefined;
    const doc = this;
    return started_value(this, name, ({ entry, label }) => {
      const key = prepared_key(name);
      return () => {
        if (entry.latched) return;
        // Before anything returns: the latch holds the doc while it waits, when no one else reads it.
        read_held(doc);
        let value;
        try {
          // A value that cannot be frozen fails like one `fn` threw.
          if (doc.live && !doc.cached) value = deep_freeze(fn.call(doc));
        } catch (thrown) {
          write_latched(doc, key, new Failed(with_provenance(thrown, { label })));
          return;
        }
        if (value === undefined) {
          // The failure of an earlier run is over.
          if (world.withoutRecording(() => doc[key]) instanceof Failed) write_latched(doc, key, undefined);
          return;
        }
        entry.latched = true;
        doc[key] = value;
        book.store.trace?.changed(doc, key);
        queueMicrotask(() => stop(book.store, entry));
      };
    });
  }

  /**
   * Replace latched value `name`, as the reader's choice does, from an event handler.
   * The name comes before the value, as the key does in `Map.set`. A doc no
   * store made holds no latched value, so nothing is written.
   * @param {string} name
   * @param {unknown} value
   */
  latch_set(name, value) {
    const book = book_of(this);
    if (book === undefined) return;
    const frozen = deep_freeze(value); // before the entry is marked: a throw leaves the latch as it was
    let entry = book.prepared.get(name);
    if (entry === undefined) book.prepared.set(name, entry = new_entry({ latched: true }));
    entry.latched = true;
    stop(book.store, entry);
    // The cause of the run that latched is not why this value changed.
    entry.follow = undefined;
    write_latched(this, prepared_key(name), frozen);
  }

  /**
   * The engine's hook, found through the proxy: the last observer of `key` has
   * gone. `key` is null when it was the last reader of the doc's inherited
   * getters and methods, which needs no check. The hook also fires while a
   * sole reader reruns, so this only queues a check that runs after the draw
   * flush.
   * @param {unknown} desc
   * @param {string|symbol|null} key
   */
  onRemovedLastObserver(desc, key) {
    const book = book_of(this);
    if (book === undefined) return;
    if (key === 'doc_db') { book.store.check_release(this); return; }
    const name = prepared_name(key);
    if (name !== null) book.store.check_prepared(this, name);
  }

  /**
   * Why computed value `name` is what it is: `{name, value}` or `{name,
   * error, provenance}`, and `inputs`, each `kind#key.field` it read.
   * @param {string} name
   * @returns {{name: string, inputs: string[], value?: unknown, error?: unknown, provenance?: string[]}}
   */
  explain(name) {
    const getter = Object.getOwnPropertyDescriptor(computed_owner(this, name), name).get;
    const { value, error, reads } = reads_of(() => getter.call(this));
    const out = { name: label_of(this, name), inputs: reads.filter((r) => r.stored).map(label_read) };
    if (error === undefined) out.value = value;
    else { out.error = error; out.provenance = error?.provenance ?? []; }
    return out;
  }
}

// The prepared or latched value `name` of `doc`, a doc its store made. The first
// read makes its entry and starts the repeater `start` returns; a stored failure
// is rethrown.
/**
 * @param {Doc} doc
 * @param {string} name
 * @param {(value: {entry: PreparedEntry, label: string}) => () => void} start
 */
function started_value(doc, name, start) {
  const book = book_of(doc);
  if (!book.prepared.has(name)) {
    if (inspecting) return undefined;
    const label = label_of(doc, name);
    const entry = new_entry({ follow: book.store.trace?.follow(label) });
    book.prepared.set(name, entry);
    try {
      entry.handle = detached_reader(book.store, label, entry, start({ entry, label }));
    } catch (thrown) {
      // A latch whose subscribe threw: no entry is left, so the next read starts it again.
      book.prepared.delete(name);
      book.store.followed.delete(entry);
      throw thrown;
    }
    book.store.check_prepared(doc, name);
  }
  const value = doc[prepared_key(name)];
  if (value instanceof Failed) rethrow(value.error);
  return value;
}

// The repeater of a prepared or latched value, its runs followed when the store traces.
/**
 * @param {Store} store
 * @param {string} label
 * @param {PreparedEntry} entry
 * @param {() => void} run
 */
function detached_reader(store, label, entry, run) {
  const { follow } = entry;
  if (follow === undefined) return detached(label, run);
  store.followed.add(entry);
  const handle = detached(label, () => {
    follow.run(run);
    if (entry.handle) follow.saw(entry.handle.repeater);
  });
  follow.saw(handle.repeater);
  return handle;
}

/**
 * Internal to Gad's modules. The cause of the last run of prepared or latched value `name` of a traced store's `doc`.
 * @param {Doc} doc
 * @param {string} name
 */
export function prepared_cause(doc, name) {
  return book_of(doc)?.prepared.get(name)?.follow?.cause;
}

/**
 * @param {Store} store
 * @param {PreparedEntry} entry
 */
function stop(store, entry) {
  store.followed.delete(entry);
  if (entry.handle === null) return;
  entry.handle.dispose();
  entry.handle = null;
}

// The counts of `kind`'s values by name, an empty map made on the first ask.
/**
 * @template {object} T
 * @param {Map<string, Map<string, T>>} counts
 * @param {string} kind
 * @returns {Map<string, T>}
 */
function counts_of_kind(counts, kind) {
  let named = counts.get(kind);
  if (named === undefined) counts.set(kind, named = new Map());
  return named;
}

// The arguments of a prepared value share one count.
/** @type {(name: string) => string} */
const prepared_count_name = (name) => name.split(':')[0];

/**
 * @param {string} kind
 * @param {string} name
 * @returns {ComputedCounts}
 */
function computed_counts_of(kind, name) {
  const named = counts_of_kind(computed_counts, kind);
  let counts = named.get(name);
  if (counts === undefined) named.set(name, counts = { reads: 0, errors: 0 });
  return counts;
}

/**
 * @param {{kind: string, name: string}} value
 * @returns {PreparedCounts}
 */
function prepared_counts_of({ kind, name }) {
  const named = counts_of_kind(prepared_counts, kind);
  const count_name = prepared_count_name(name);
  let counts = named.get(count_name);
  if (counts === undefined) named.set(count_name, counts = { starts: 0, runs: 0, errors: 0, teardowns: 0 });
  return counts;
}

/**
 * @param {Doc} doc
 * @param {string} name
 * @returns {object}
 */
function computed_owner(doc, name) {
  for (let p = Object.getPrototypeOf(doc); p && p !== Doc.prototype; p = Object.getPrototypeOf(p)) {
    if (Object.hasOwn(p, name) && Object.hasOwn(p.constructor.computed, name)) return p;
  }
  throw new Error(`${doc.id}: no computed value ${name}`);
}

/**
 * Internal to Gad's modules. A doc's id, or `'(observable)'` for anything else,
 * read without recording: the caller may stand in a writer's or a draw's recording.
 * @param {object | undefined} object
 */
export function name_of(object) {
  return object instanceof Doc ? world.withoutRecording(() => object.id) : '(observable)';
}

/**
 * Internal to Gad's modules. A field of an observable as `kind#key.field`.
 * @param {{object: object, key: PropertyKey}} read
 */
export function label_read({ object, key }) {
  return `${name_of(object)}.${String(key)}`;
}

// Raised while a developer's view reads (`inspect`): a read then loads and starts nothing.
let inspecting = 0;

/**
 * Internal to Gad's modules. Run `fn` as a view that only reads (gad/devtools.mjs):
 * it records nothing, `store.doc` neither counts nor subscribes, a computed value
 * counts no read, and a prepared or latched value that has not started is
 * `undefined` and stays unstarted.
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function inspect(fn) {
  inspecting++;
  try { return world.withoutRecording(fn); } finally { inspecting--; }
}

/** @param {Doc} doc */
function has_no_source(doc) {
  return is_local(doc) || doc.constructor.derived;
}

/** @type {(doc: Doc) => boolean} */
const is_local = (doc) => book_of(doc)?.local === true;

// The order of `STATES`. `delay` hides the `updating` of an announced handover and a `loading` that have not
// waited yet: loading then shows as initiating, the other as the row below.
/**
 * @param {Doc} doc
 * @param {boolean} delay
 * @returns {DocState}
 */
function derive_state(doc, delay) {
  // Before anything returns: a reader of the state alone is to learn that a missing or deleted doc came back.
  if (!has_no_source(doc)) read_held(doc);
  const error = doc.error;
  const error_state = error && error.from !== 'action' ? ERROR_POLICY[error.class]?.state : undefined;
  if (error_state !== undefined) return error_state;
  if (doc.gone) return 'deleted';
  if (has_delete_job(doc)) return 'deleting';
  const update_job = Object.keys(doc.jobs).length > 0;
  if (doc.data === undefined) {
    if (has_no_source(doc)) return delay && load_of(doc).in_delay(doc) ? 'initiating' : 'loading';
    const link = doc.store?.net.link;
    if ((error && error.from !== 'action') || link === 'down' || doc.not_live) return 'unavailable';
    if (!doc.subscribed || link !== 'up') return 'initiating';
    return delay ? 'initiating' : 'loading';
  }
  if (doc.lock_reason) return 'locked';
  if (Object.keys(doc.flux).length) return 'flux';
  // A `cached` doc its source cannot keep live has nothing on its way.
  if (update_job || (doc.cached && !doc.not_live && !(doc.handover && delay)) || doc.deriving) return 'updating';
  if (data_changed(doc)) return 'changed';
  if (!doc.acknowledged && doc.membership_changed()) return 'changed';
  return 'normal';
}

/**
 * Internal to Gad's modules. Whether `doc`'s data differs from the version the tab accepted.
 * @param {Doc} doc
 */
export function data_changed(doc) {
  // To any depth: the engine's own limit, 8, calls equal data below it different.
  return !doc.acknowledged && doc.doc_old !== undefined && !world.sameAsPreviousDeep(doc.doc_old, doc.doc_db, Infinity);
}

// How the load of a doc with no data is delayed, by where the doc's data comes from. `waits`:
// the doc times a delay of its own. `is_input`: a derived doc that reads it waits for that delay.
// `in_delay`, for a doc with no source: its load is still inside the delay, given that it has not
// `waited`. A local doc's load runs from when it is made; a derived doc's is that of the docs it
// reads. An action's error ends no load.
/** @typedef {{waits: (doc: Doc) => boolean, is_input: boolean, in_delay?: (doc: Doc) => boolean}} Load */
/** @type {Record<'derived'|'local'|'sourced', Load>} */
const LOADS = {
  derived: { waits: () => false, is_input: false, in_delay: (doc) => input_in_delay(doc) },
  local: { waits: () => true, is_input: true, in_delay: () => true },
  sourced: { waits: (doc) => doc.subscribed && (!doc.error || doc.error.from === 'action'), is_input: true },
};

/** @param {Doc} doc */
function load_of(doc) {
  if (doc.constructor.derived) return LOADS.derived;
  return is_local(doc) ? LOADS.local : LOADS.sourced;
}

// Whether a doc is waiting on a load or the hub that comes after an announced stop, which is
// what the delay times.
/** @param {Doc} doc */
function waits(doc) {
  if (doc.cached && doc.handover) return true;
  if (doc.doc_db !== undefined || doc.gone) return false;
  return load_of(doc).waits(doc);
}

// Whether a doc that derived `doc`'s data waits for, read by it or by a prepared value it read, is
// still inside its own delay. A reader of this is told when that doc's shown state changes.
/** @param {Doc} doc */
function input_in_delay(doc) {
  /** @type {Set<NonNullable<PreparedEntry['handle']>>} */
  const seen = new Set(); // two prepared values may read each other
  /** @type {(reads: {object: object, key: string|symbol|null}[]) => boolean} */
  const waiting = (reads) => reads.some(({ object, key }) => {
    if (!(object instanceof Doc) || typeof key !== 'string') return false;
    if (key === 'doc_db') return load_of(object).is_input && object.doc_db === undefined && object.shown_state === 'initiating';
    const name = prepared_name(key);
    const handle = name === null ? null : book_of(object)?.prepared.get(name)?.handle;
    if (!handle || seen.has(handle)) return false;
    seen.add(handle);
    return waiting(world.sourcesOf(handle.repeater));
  });
  return waiting(reads_of(() => doc.data).reads);
}

/**
 * The store: registers the kinds, makes each doc once, subscribes it through
 * the source while it is observed and applies what the source sends.
 */
export class Store {
  /**
   * @param {{agent?: string|null, source?: Source|null, ceiling?: number, max_idle?: number, idle_ms?: number|null,
   *   trace?: boolean}} [options]
   */
  constructor({ agent = null, source = null, ceiling = DOC_CEILING, max_idle = Infinity, idle_ms = IDLE_MS, trace = false } = {}) {
    if (typeof max_idle !== 'number' || Number.isNaN(max_idle) || max_idle < 0) {
      throw new RangeError('max_idle must be a non-negative number');
    }
    if (idle_ms !== null && (typeof idle_ms !== 'number' || Number.isNaN(idle_ms) || idle_ms < 0)) {
      throw new RangeError('idle_ms must be null or a non-negative number');
    }
    /** How many docs the store holds before `stats()` and the console warn: settable. */
    this.ceiling = ceiling;
    /** @type {number|null} */
    this.warned = null;
    /** The most unused subscriptions to keep, the one unused longest going first: no limit unless a page sets one. */
    this.max_idle = max_idle;
    /** How long an unused subscription is kept, in ms (`0` releases it after the flush, `null` never does). */
    this.idle_ms = idle_ms;
    /** Docs still subscribed that nothing uses, each with when it was last used, the longest unused first. */
    /** @type {Map<Doc, number>} */
    this.idle = new Map();
    /** @type {ReturnType<typeof setTimeout>|null} */
    this.idle_timer = null; // one for them all, set for the first of them
    /** @type {string|null} This browser's agent: a change whose `by` differs is another agent's. */
    this.agent = agent;
    /** @type {Source|null} Where docs are subscribed: `{sub(doc), unsub(doc)}`, the link in the end. */
    this.source = source;
    /** Release and teardown checks queued and not yet run: stage 4's `settled()` waits on it. */
    this.pending_checks = 0;
    /** The link's state, `connecting`, `up` or `down`, which every doc's state reads. */
    this.net = observable({ link: /** @type {'connecting'|'up'|'down'} */ ('connecting') });
    /** The page: `lock` `{why}` while it travels, which every `can_act` reads. */
    this.page = observable({ lock: /** @type {Readonly<{why: string}>|null} */ (null) });
    this.job_ids = 0;
    // Versions this store's actions were answered with, oldest first, and the docs a surprise
    // at a version not yet answered left unacknowledged: both match an own change to a surprise.
    /** @type {Set<string>} */
    this.answered = new Set();
    /** @type {Map<string, Set<Doc>>} */
    this.surprised = new Map();
    /** @type {Map<string, typeof Doc>} */
    this.kinds = new Map();
    /** @type {Map<string, Doc>} */
    this.docs = new Map();
    /** @type {Map<string, number>} */
    this.hits = new Map();
    this.locals = 0;
    /** The subscription trace (gad/trace.mjs), or null. */
    this.trace = trace ? new Trace() : null;
    // The followed prepared and latched values that run, local docs' too, which `docs` does not hold.
    /** @type {Set<PreparedEntry>} */
    this.followed = new Set();
  }

  /**
   * With `trace: true`, one plain entry for each subscription that lives or
   * lived since the store was made, oldest first; else `undefined`. An entry is
   * `{id, origin, host, path, cause, after, round, read, sent, data, released,
   * readers, holds}`. `origin` is `'pushed'` when the hub pushed the doc before
   * this tab sent a `sub`, else `'request'`. `host` is the name of the host that
   * first read the doc, also through a prepared value or a relation, or `null`
   * when no host did. `path` names the first reader,
   * then each prepared value and relation it followed, then the doc:
   * `['app-repo-page', 'repos#r.mount:a', 'tree#a']`. `cause` is that reader's
   * run (`{reason, draw?, from?, field?}`), `after` the doc whose change caused
   * it and `round` one more than that doc's, else 1. `read`, `sent`, `data` and
   * `released` are ms since the store was made. All of these are `null` for
   * what has not happened. `readers` lists `{path}` for each host and prepared
   * value that holds the doc now, `holds` the rest of what keeps it:
   * `{what, count?}` with `what` `view`, `idle`, `grace`, `link`,
   * `release-pending` or `observer` (one the trace cannot name). Reading takes
   * no hold and subscribes nothing.
   */
  subscriptions() {
    return this.trace?.snapshot(this);
  }

  /**
   * Internal to Gad's modules. What the store itself holds `doc` by.
   * @param {Doc} doc
   */
  holds(doc) {
    const book = book_of(doc);
    return { views: book.views ?? 0, held: book.held, checking: book.checking };
  }

  /** Internal to Gad's modules. The repeater and reader path of each followed prepared or latched value. */
  *prepared_readers() {
    for (const { handle, follow } of this.followed) {
      if (handle && follow) yield { repeater: handle.repeater, path: follow.path };
    }
  }

  /**
   * Register kinds: each `static computed` entry, its own or inherited, becomes a recording getter.
   * @param {...typeof Doc} kinds
   * @returns {this}
   */
  register(...kinds) {
    for (const Kind of kinds) {
      if (!(Kind.prototype instanceof Doc)) throw new TypeError(`${Kind.name} does not extend Doc`);
      if (!Object.hasOwn(Kind, 'kind')) throw new TypeError(`${Kind.name} has no static kind`);
      const known = this.kinds.get(Kind.kind);
      if (known && known !== Kind) throw new Error(`kind ${Kind.kind} is already registered`);
      check_names(Kind);
      // Each class's own statics go on its own prototype, so a subclass inherits and overrides as JavaScript does.
      for (let level = Kind; level !== Doc; level = Object.getPrototypeOf(level)) {
        for (const [group, install] of Object.entries(INSTALLERS)) {
          if (Object.hasOwn(level, group)) install(level, Kind.kind);
        }
      }
      this.kinds.set(Kind.kind, Kind);
    }
    return this;
  }

  /**
   * The doc of `kind` (a name or a registered class) and `key`, made once.
   * Each access is the doc's read path: it is watched, so a doc nothing holds
   * is subscribed here and released after the flush if nothing observes it.
   * `kind` comes before `key`, the order of the doc's `kind#key` id.
   * @param {string|typeof Doc} kind
   * @param {string} key
   * @returns {Doc}
   */
  doc(kind, key) {
    const Kind = this.kind_of(kind);
    if (inspecting) return this.peek(Kind, key);
    const id = doc_id({ kind: Kind.kind, key });
    this.hits.set(id, (this.hits.get(id) ?? 0) + 1);
    const doc = this.peek(Kind, key);
    this.watched(doc);
    this.trace?.read(doc);
    return doc;
  }

  /**
   * The docs of `kind` for `keys`, every one read before deciding, so all of
   * them are asked for in one round trip: a frozen array, or `undefined` while
   * any has no data.
   * @param {string|typeof Doc} kind
   * @param {readonly string[]|ReadonlySet<string>} keys
   * @returns {readonly Doc[]|undefined}
   */
  gather(kind, keys) {
    /** @type {Doc[]} */
    const docs = [];
    let missing = false;
    for (const key of keys) {
      const doc = this.doc(kind, key);
      if (doc.data === undefined) missing = true;
      docs.push(doc);
    }
    return missing ? undefined : Object.freeze(docs);
  }

  /**
   * The doc of `kind` and `key`, made once, without watching it: the link makes
   * the docs a `tx` brings (a pushed member or referent) this way. The hub has
   * subscribed such a doc, and no reader holds it until one reads it through `doc()`.
   * `kind` comes before `key`, the order of the doc's `kind#key` id.
   * @param {string|typeof Doc} kind
   * @param {string} key
   * @returns {Doc}
   */
  peek(kind, key) {
    const Kind = this.kind_of(kind);
    const id = doc_id({ kind: Kind.kind, key });
    let doc = this.docs.get(id);
    if (doc === undefined) {
      doc = observable(new Kind(key));
      Object.assign(gad_of(doc), new_book(this, false));
      this.docs.set(id, doc);
      this.check_ceiling();
    }
    return doc;
  }

  // Past the ceiling the store says so on the console, once per crossing and
  // per ceiling: a runaway is seen without anyone asking `stats()`.
  check_ceiling() {
    if (this.docs.size <= this.ceiling) { this.warned = null; return; }
    if (this.warned === this.ceiling) return;
    this.warned = this.ceiling;
    /** @type {Record<string, number>} */
    const counts = {};
    for (const doc of this.docs.values()) counts[doc.kind] = (counts[doc.kind] ?? 0) + 1;
    console.warn(`gad store: ${ceiling_warning({ docs: this.docs.size, ceiling: this.ceiling, counts })}`);
  }

  /**
   * A doc is being read: subscribe it when the source does not hold it, or take it back from the unused ones.
   * @param {Doc} doc
   */
  watched(doc) {
    const book = book_of(doc);
    if (in_use(doc, book)) return;
    if (has_no_source(doc)) return;
    if (this.idle.has(doc)) {
      this.#cancel_idle(doc);
      this.check_release(doc);
      return;
    }
    this.#subscribe(doc);
    this.check_release(doc);
  }

  // `held` is set before `sub`, so a read from inside it subscribes nothing again,
  // and taken back when it throws, so the next read asks again.
  /** @param {Doc} doc */
  #subscribe(doc) {
    const book = book_of(doc);
    book.held = true;
    this.trace?.hold(doc);
    try {
      // Apart from the reader's recording: what the source reads to subscribe (the link reads the
      // doc's data, gone and version for a resume) would rerun the reader at the doc's first change.
      world.withoutRecording(() => this.source?.sub(doc));
    } catch (thrown) {
      book.held = false;
      // A collection view's hold outlives the failed read, so the trace entry stays open for it.
      if (!book.views) this.trace?.released(doc);
      throw thrown;
    }
  }

  /**
   * A collection view keeps its ranges live until disposed, even between draws.
   * @param {Doc} doc
   * @param {{push_members?: boolean}} [options]
   * @returns {() => void}
   */
  watch_collection(doc, { push_members = true } = {}) {
    const book = book_of(doc);
    if (has_no_source(doc)) return () => {};
    const options = { push_members };
    this.trace?.hold(doc);
    try {
      this.source?.sub(doc, options);
    } catch (thrown) {
      if (!book.held && !book.views) this.trace?.released(doc);
      throw thrown;
    }
    book.views = (book.views ?? 0) + 1;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      book.views--;
      this.source?.unsub(doc, options);
      if (!book.views && !book.held) this.#released(doc);
    };
  }

  // The release check: the engine's hook fires while a sole reader reruns too, so
  // the check waits for the next macrotask, after the shared draw flush.
  /** @param {Doc} doc */
  check_release(doc) {
    if (has_no_source(doc)) return;
    this.#queue_check(book_of(doc), () => this.release(doc));
  }

  // Run `check` in the next macrotask, unless one is already queued for `target`.
  /**
   * @param {{checking: boolean}} target
   * @param {() => void} check
   */
  #queue_check(target, check) {
    if (target.checking) return;
    target.checking = true;
    this.pending_checks++;
    all_checks++;
    setTimeout(() => {
      target.checking = false;
      this.pending_checks--;
      all_checks--;
      check();
    }, 0);
  }

  /**
   * Unwatched: when nothing observes `doc_db`, keep `doc` subscribed and `live`
   * among the unused ones for `idle_ms`, or evict it at once when nothing is
   * kept (`max_idle === 0` or `idle_ms === 0`) or a collection view holds it.
   * Eviction sends `unsub` and marks held data `cached`. A doc observed again
   * is taken back or subscribed again.
   * @param {Doc} doc
   */
  release(doc) {
    const book = book_of(doc);
    if (has_no_source(doc)) return;
    if (world.hasObservers(doc, 'doc_db')) {
      this.#cancel_idle(doc);
      if (!book.held) this.#subscribe(doc);
      return;
    }
    if (!book.held) return;
    if (book.views > 0 || this.max_idle === 0 || this.idle_ms === 0) {
      this.#evict(doc);
      return;
    }
    this.#park_idle(doc);
  }

  /**
   * Evict one unobserved doc now, sending `unsub` and marking held data `cached`.
   * @param {Doc} doc
   * @returns {boolean}
   */
  evict(doc) {
    const book = book_of(doc);
    if (!book || has_no_source(doc)) return false;
    if (world.hasObservers(doc, 'doc_db')) { this.#cancel_idle(doc); return false; }
    if (!book.held) { this.#cancel_idle(doc); return false; }
    this.#evict(doc);
    return true;
  }

  /** Evict every unused doc now; returns how many were evicted. */
  evict_idle() {
    let n = 0;
    for (const doc of [...this.idle.keys()]) if (this.evict(doc)) n++;
    return n;
  }

  /** @param {Doc} doc */
  #cancel_idle(doc) {
    this.idle.delete(doc);
    if (this.idle.size === 0) this.#stop_idle_timer();
  }

  /** @param {Doc} doc */
  #park_idle(doc) {
    this.#cancel_idle(doc);
    this.idle.set(doc, Date.now());
    while (this.idle.size > this.max_idle) this.evict(this.idle.keys().next().value);
    this.#time_idle();
  }

  // Waits for the doc unused longest. A doc used again only leaves `idle`, so the timer may come
  // early for the next one, and then waits again.
  #time_idle() {
    if (this.idle_timer !== null || this.idle.size === 0 || !Number.isFinite(this.idle_ms ?? Infinity)) return;
    const [used] = this.idle.values();
    this.idle_timer = setTimeout(() => {
      this.idle_timer = null;
      for (const [doc, last_used] of this.idle) {
        if (Date.now() - last_used < this.idle_ms) break;
        this.evict(doc);
      }
      this.#time_idle();
    }, Math.min(MAX_TIMER_MS, Math.max(0, used + this.idle_ms - Date.now())));
    this.idle_timer.unref?.();
  }

  #stop_idle_timer() {
    if (this.idle_timer === null) return;
    clearTimeout(this.idle_timer);
    this.idle_timer = null;
  }

  /** @param {Doc} doc */
  #evict(doc) {
    this.#cancel_idle(doc);
    const book = book_of(doc);
    if (!book?.held) return;
    book.held = false;
    this.source?.unsub(doc);
    if (!book.views) this.#released(doc);
  }

  /** @param {Doc} doc */
  #released(doc) {
    this.trace?.released(doc);
    transaction(() => {
      doc.subscribed = false;
      doc.live = false;
      doc.handover = false; // released, not handed over: nothing is on its way to confirm it
      doc.deriving = false; // nothing says when it ends; a resume of a doc still deriving says so again
      if (doc.doc_db !== undefined) doc.cached = true;
      report_change(doc);
    });
    this.time_wait(doc);
  }

  // The teardown check of a prepared value, after the flush as the release check.
  /**
   * @param {Doc} doc
   * @param {string} name
   */
  check_prepared(doc, name) {
    const entry = book_of(doc).prepared.get(name);
    if (entry === undefined || entry.latched) return;
    this.#queue_check(entry, () => {
      const key = prepared_key(name);
      if (entry.latched || world.hasObservers(doc, key)) return;
      stop(this, entry);
      book_of(doc).prepared.delete(name);
      const counts = prepared_counts.get(doc.kind)?.get(prepared_count_name(name));
      if (counts !== undefined) counts.teardowns++;
      transaction(() => { delete doc[key]; });
    });
  }

  /**
   * A local doc: per-origin state that no source feeds and the store never
   * subscribes, made by its element, with `data` set here and by `apply`.
   * Not memoised: each origin has its own.
   * `kind` comes before `key`, the order of the doc's `kind#key` id, and `data`
   * after the key it is stored under, as the value does in `Map.set`.
   * @param {string|typeof Doc} kind
   * @param {string} key
   * @param {unknown} [data]
   * @returns {Doc}
   */
  local(kind, key, data) {
    const Kind = this.kind_of(kind);
    const doc = observable(new Kind(key));
    Object.assign(gad_of(doc), new_book(this, true));
    this.locals++;
    transaction(() => {
      doc.live = true;
      if (data !== undefined) { doc.doc_db = deep_freeze(data); doc.acknowledged = true; }
    });
    this.time_wait(doc);
    return doc;
  }

  /**
   * @param {string|typeof Doc} kind
   * @returns {typeof Doc}
   */
  kind_of(kind) {
    const Kind = typeof kind === 'string' ? this.kinds.get(kind) : kind;
    if (Kind === undefined || this.kinds.get(Kind.kind) !== Kind) throw new Error(`kind ${typeof kind === 'string' ? kind : kind?.kind ?? kind} is not registered`);
    return Kind;
  }

  /**
   * Apply what the source sent for `doc`, in one transaction:
   * `{data}` replaces it, `{patch}` merges keys over it, `{gone: true}` says
   * the source no longer has it; with `version` `{ver_base, ver_g}`, `by` the
   * agent that made the change, and `cached` when it comes from the local
   * cache. `{patch}` is an RFC 7396 merge patch. On a collection, `members`
   * (`[{kind, key}]`, in order) replaces its membership, with or without a
   * body. `append` (`{stream, at, end, items, more?}`) adds its items to the
   * doc's stream when it continues what the doc holds, and makes them the
   * stream otherwise; the link decides which appends reach here (wire rule
   * 19), and gives `rewind`, a number of items, when the append answers a
   * resume sent from that many. `stream: null` says the doc has no stream. The acknowledgement rules: `doc_old` moves to the replaced version
   * only while the doc is acknowledged, and so does a collection's `old_members`, with every change,
   * one without data or members included; a surprise clears `acknowledged`; the
   * first version arrives acknowledged; a gone doc keeps its content in
   * `doc_old`. A surprise is a change `by` another agent than `store.agent`
   * at a version none of this store's actions was answered with.
   * @param {Doc} doc
   * @param {Change} change
   */
  apply(doc, change) {
    const has_members = change.members !== undefined;
    if (has_members && !doc.takes_members) {
      throw new TypeError(`${doc.id}: members apply only to a collection`);
    }
    const has_stream = change.append !== undefined || change.stream === null;
    const key = change.version === undefined ? null : version_key(change.version);
    const surprise = change.by !== undefined && change.by !== this.agent && !(key !== null && this.answered.has(key));
    transaction(() => {
      const before = doc.doc_db;
      const was_acknowledged = doc.acknowledged;
      // The first version arrives acknowledged, whoever made it.
      let first = !doc.has_data();
      // The accepted version moves to the one replaced: called before `doc.version` is written.
      const keep_accepted = () => { doc.doc_old = before; doc.old_version = doc.version; };
      if (change.data === undefined && change.patch === undefined && !change.gone) {
        // Membership or the version alone: the data stays as it is.
        if (!has_members && !change.version && !has_stream) throw new TypeError(`${doc.id}: a change needs data, patch, gone, members, a stream or a version`);
        // It still replaces a version: while acknowledged, the accepted one moves to what was shown.
        if (was_acknowledged && before !== undefined) keep_accepted();
      } else if (change.gone) {
        if (before !== undefined) keep_accepted();
        doc.doc_db = undefined;
        doc.gone = true;
        doc.live = false;
        doc.cached = false;
      } else {
        let next;
        if (change.data !== undefined) next = deep_freeze(change.data);
        else next = merge_patch({ target: before ?? EMPTY, patch: change.patch });
        if (before === undefined) {
          // A pending deletion leaves the version the reader saw. Compare a
          // surprise restore with it, but only the new surprise needs an answer.
          if (doc.gone && !was_acknowledged && doc.doc_old !== undefined) first = false;
          this.forget_surprises(doc);
          doc.acknowledged = true;
        } else if (doc.acknowledged) keep_accepted();
        doc.doc_db = next;
        doc.gone = false;
        doc.cached = change.cached === true;
        if (doc.error && doc.error.from !== 'action') doc.error = null;
      }
      doc.apply_members(change.members, { surprise: surprise && !first, was_acknowledged });
      if (change.append !== undefined) doc.stream = stream_after(doc.stream, change.append, change.rewind);
      else if (change.stream === null && doc.stream !== null) doc.stream = null;
      if (surprise && !first) this.surprise(doc, key);
      if (change.version) doc.version = Object.freeze({ ver_base: change.version.ver_base, ver_g: change.version.ver_g });
      doc.update_range_metadata();
      // A job whose answer has arrived is checked with each version applied.
      this.recheck(doc);
      // Inside the transaction: the reruns it wakes at its close look up this change's number.
      this.trace?.changed(doc);
    });
    if (doc_has_data(doc)) this.trace?.data(doc);
    this.time_wait(doc);
  }

  /**
   * Check again the answered jobs of `doc`: the link calls it when a resume confirms a doc without a `tx`.
   * @param {Doc} doc
   */
  recheck(doc) {
    const answered = book_of(doc)?.answered;
    if (answered?.size) transaction(() => { for (const settle of [...answered.values()]) settle(); });
  }

  /**
   * Internal to Gad's modules. Drop the surprises kept for `doc`: no answer is to acknowledge them.
   * @param {Doc} doc
   */
  forget_surprises(doc) {
    const book = book_of(doc);
    for (const key of book.surprises) this.surprised.get(key)?.delete(doc);
    book.surprises.clear();
  }

  // A surprise: the doc is no longer acknowledged, and its version is kept so
  // an answer naming that version can acknowledge it again. One without a version
  // is kept as `UNVERSIONED`, which no answer names.
  /**
   * @param {Doc} doc
   * @param {string|null} key
   */
  surprise(doc, key) {
    doc.acknowledged = false;
    book_of(doc).surprises.add(key ?? UNVERSIONED);
    if (key === null) return;
    let docs = this.surprised.get(key);
    if (docs === undefined) this.surprised.set(key, docs = new Set());
    docs.add(doc);
  }

  // An action's answer named `versions`: a later change at one of them is
  // expected, and a doc left unacknowledged only by changes at them is
  // acknowledged again, since a source publishes before it answers.
  /** @param {Version[]} versions */
  answer_versions(versions) {
    for (const version of versions) {
      const key = version_key(version);
      this.answered.delete(key);
      this.answered.add(key);
      if (this.answered.size > ANSWERED_KEPT) this.answered.delete(this.answered.values().next().value);
      const docs = this.surprised.get(key);
      if (docs === undefined) continue;
      this.surprised.delete(key);
      for (const doc of docs) {
        const book = book_of(doc);
        book.surprises.delete(key);
        if (book.surprises.size === 0) doc.acknowledge();
      }
    }
  }

  /**
   * Write facts about `doc` the source or the link learned, the fields of `Facts`.
   * Plain data is deep-frozen. The one place that times the delay.
   * @param {Doc} doc
   * @param {Facts} facts
   */
  set_facts(doc, facts) {
    transaction(() => {
      for (const [name, value] of Object.entries(facts)) {
        if (!FACTS.has(name)) throw new TypeError(`${name} is not a fact set_facts writes`);
        doc[name] = deep_freeze(value);
      }
      this.trace?.changed(doc);
    });
    this.time_wait(doc);
  }

  // The one delay: once a doc waits on a read, a load or an announced handover, `waited` turns
  // true after UPDATING_AFTER_MS if it still waits; it turns false when it stops. The timer runs
  // from the first moment the doc waits, whatever is written meanwhile: failed connection
  // attempts during a handover do not start it again.
  /** @param {Doc} doc */
  time_wait(doc) {
    const book = book_of(doc);
    // A handover ends with the `cached` it explains, however the doc was confirmed or replaced.
    if (doc.handover && !doc.cached) transaction(() => { doc.handover = false; report_change(doc); });
    if (waits(doc)) {
      if (book.timer !== null || doc.waited) return;
      book.timer = setTimeout(() => {
        book.timer = null;
        if (waits(doc)) transaction(() => { doc.waited = true; report_change(doc); });
      }, UPDATING_AFTER_MS);
      return;
    }
    if (book.timer !== null) { clearTimeout(book.timer); book.timer = null; }
    if (doc.waited) transaction(() => { doc.waited = false; report_change(doc); });
  }

  /**
   * Lock the whole page while it travels (`why`), or unlock it (`null`).
   * @param {string|null} why an empty text locks too: `can_act` then gives a reason of its own
   */
  page_lock(why) {
    transaction(() => { this.page.lock = why === null ? null : Object.freeze({ why }); });
  }

  /**
   * Run action `name` on `doc` through the source's `method(doc, name, params,
   * {version})`, which resolves `{result, versions}` or throws (a dry run also
   * gets a `signal`, aborted at its deadline). `via` is another path of the
   * same shape for this one action; its answer did not come on the doc's
   * connection, so `settled` is told `{outside: true}`. `doc.action`
   * is the way in; it has checked `can_act`. A job clears on an answer whose
   * `versions` is empty; else when the source's `settled(doc, versions)` says
   * the doc shows them (the link), or, for a doc no source settles, with the
   * first version applied after the answer, which the store asks for. An action
   * unanswered at its deadline may still run: its job stays, marked `late`, and
   * the answer settles it whenever it comes. Nothing reports it as failed, so
   * nobody sends it again under a new `req`. An answered action whose change
   * the doc never shows reports at the deadline counted from then. With `queue`
   * it is sent once the doc's earlier queued actions settled; without, at once.
   * @param {Doc} doc
   * @param {string} name
   * @param {ActionOptions & {params: Record<string, unknown>}} action
   * @returns {Promise<unknown>}
   */
  act(doc, name, { params, kind, label = name, deadline = ACTION_DEADLINE_MS, staged, via, queue = false }) {
    const source = this.source;
    if (typeof (via ?? source?.method) !== 'function') {
      return Promise.reject(new Error(`${doc.id}: the source has no method path for action ${name}`));
    }
    params = deep_freeze({ ...params });
    if (params.dry_run === true) return this.dry_run(doc, name, params, { deadline, via });
    const book = book_of(doc);
    const id = String(++this.job_ids);
    const job = { kind: kind ?? (name === 'delete' ? 'delete' : 'update'), label, deadline: null };
    write_job(doc, id, job);
    return new Promise((resolve, reject) => {
      const send = () => new Promise((done) => {
        /** @type {(error: DocError|null, ok: boolean, result: unknown) => void} */
        const finish = (error, ok, result) => {
          if (ok) resolve(result); else reject(error);
          done();
        };
        this.send(doc, name, params, { id, job, deadline, staged, via, finish });
      });
      if (queue) book.queue = book.queue.then(send);
      else send();
    });
  }

  // Send one queued job and settle it: `finish(error, ok, result)` once.
  /**
   * @param {Doc} doc
   * @param {string} name
   * @param {Record<string, unknown>} params
   * @param {{id: string, job: Job, deadline: number, staged?: object, via?: Method,
   *   finish: (error: DocError|null, ok: boolean, result: unknown) => void}} options `id` is the job's id
   */
  send(doc, name, params, { id, job, deadline, staged, via, finish }) {
    const book = book_of(doc);
    const seconds = Math.round(deadline / 1000);
    const delay = Math.min(MAX_TIMER_MS, deadline);
    let answered = false;
    let settled = false;
    let result;
    let timer;
    /** @type {(error: DocError|null, ok: boolean) => void} */
    const settle = (error, ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      book.answered.delete(id);
      transaction(() => {
        write_job(doc, id, undefined);
        // An action's error never replaces a read error: the source alone clears that.
        if (error) { if (doc.error === null || doc.error.from === 'action') doc.error = error; }
        else {
          if (doc.error?.from === 'action') doc.error = null;
          if (staged !== undefined && doc.doc_new === staged) doc.doc_new = undefined;
        }
      });
      finish(error, ok, result);
    };
    const due = Date.now() + deadline;
    const unseen = () => settle(gad_error('transient', `change not seen in ${seconds} s`, 'action'), true);
    let late = false;
    write_job(doc, id, { ...job, deadline: due });
    timer = setTimeout(() => {
      if (answered) return unseen();
      // Unanswered, the action may still run: the job stays and says so.
      late = true;
      write_job(doc, id, { ...job, deadline: due, late: true });
    }, delay);
    // A staged change carries the accepted version, so the source refuses it over an unseen one.
    const version = world.withoutRecording(() => (staged !== undefined && !doc.acknowledged ? doc.old_version : doc.version));
    this.#call_method(doc, { name, params, options: { version }, via }).then((answer) => {
      if (settled) return;
      answered = true;
      // A late answer's change gets a wait of its own before it reports as unseen.
      if (late) timer = setTimeout(unseen, delay);
      result = answer?.result;
      const versions = answer?.versions;
      if (Array.isArray(versions)) this.answer_versions(versions);
      if (Array.isArray(versions) && versions.length === 0) return settle(null, true);
      // A source that settles on the answer's versions (the link) says when the
      // doc shows the action's effect: true, false until then, or undefined for
      // a doc it does not feed, which keeps the interim rule. An answer that
      // came by `via` is outside the doc's connection, and the source is told.
      // A store with no source sends by `via` alone.
      const shows = typeof this.source?.settled === 'function'
        ? () => this.source.settled(doc, Array.isArray(versions) ? versions : [], { outside: via !== undefined }) : () => undefined;
      const verdict = shows();
      if (verdict === true) return settle(null, true);
      if (verdict === false) { book.answered.set(id, () => { if (shows()) settle(null, true); }); return; }
      book.answered.set(id, () => settle(null, true));
      this.read_again(doc);
    }, (thrown) => settle(action_error(thrown), false));
  }

  // An action's call: by `via` when it has one, else the source's `method`.
  /**
   * @param {Doc} doc
   * @param {{name: string, params: Record<string, unknown>, options: Parameters<Method>[3], via?: Method}} action
   * @returns {ReturnType<Method>}
   */
  #call_method(doc, { name, params, options, via }) {
    return call(() => (via ? via(doc, name, params, options) : this.source.method(doc, name, params, options)));
  }

  // A dry run changes nothing: no job, no queue, and its body is its caller's.
  /**
   * @param {Doc} doc
   * @param {string} name
   * @param {Record<string, unknown>} params
   * @param {{deadline: number, via?: Method}} options
   * @returns {Promise<unknown>}
   */
  dry_run(doc, name, params, { deadline, via }) {
    const abort = new AbortController();
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => {
        // Rejected before the abort: a method that rejects on the signal would win the race.
        reject(gad_error('transient', `no answer in ${Math.round(deadline / 1000)} s`, 'action'));
        abort.abort();
      }, Math.min(MAX_TIMER_MS, deadline));
    });
    const version = world.withoutRecording(() => doc.version);
    const options = { version, signal: abort.signal };
    const answer = this.#call_method(doc, { name, params, options, via });
    return Promise.race([answer, late]).then(
      (reply) => reply?.result,
      (thrown) => { throw thrown?.from === 'action' ? thrown : action_error(thrown); },
    ).finally(() => clearTimeout(timer));
  }

  // Ask for the doc's next version, through the source's `read` when it has one.
  /** @param {Doc} doc */
  read_again(doc) { this.source?.read?.(doc); }

  /**
   * What the store holds, as the yardstick: docs by kind with their states,
   * how many are observed and how many stale; hits per doc (lookups through
   * `doc()`); reads and failures per computed value; starts, runs, failures
   * and teardowns per prepared value; release checks still queued. Holding
   * more docs than `ceiling`, it carries `warning`: the count, the ceiling and
   * the kinds with the most docs. A doc whose state throws, as a derived one's
   * does when its data throws, counts under the state `failed`. Asking counts
   * no hit and no read, and subscribes nothing.
   * @returns {Stats}
   */
  stats() {
    /** @type {Record<string, KindStats>} */
    const kinds = {};
    let observed = 0;
    let idle = 0;
    for (const doc of this.docs.values()) {
      const { kind, state, stale } = inspect(() => ({ kind: doc.kind, state: state_or_failed(doc), stale: doc.stale }));
      const entry = kinds[kind] ??= { docs: 0, observed: 0, idle: 0, stale: 0, states: {} };
      entry.docs++;
      entry.states[state] = (entry.states[state] ?? 0) + 1;
      if (stale) entry.stale++;
      if (world.hasObservers(doc, 'doc_db')) { entry.observed++; observed++; }
      if (this.idle.has(doc)) { entry.idle++; idle++; }
    }
    const hits = Object.fromEntries([...this.hits].sort((a, b) => b[1] - a[1]));
    const computed = this.#of_registered(computed_counts);
    const prepared = this.#of_registered(prepared_counts);
    /** @type {Stats} */
    const out = { docs: this.docs.size, ceiling: this.ceiling, locals: this.locals, observed, idle, max_idle: this.max_idle, kinds, hits, computed, prepared, pending_checks: this.pending_checks };
    if (out.docs > this.ceiling) {
      const counts = Object.fromEntries(Object.entries(kinds).map(([kind, entry]) => [kind, entry.docs]));
      out.warning = ceiling_warning({ docs: out.docs, ceiling: this.ceiling, counts });
    }
    return out;
  }

  // Copies of the counts whose kind is registered here, each under `kind.name`.
  /**
   * @template {object} T
   * @param {Map<string, Map<string, T>>} counts
   * @returns {Record<string, T>}
   */
  #of_registered(counts) {
    /** @type {Record<string, T>} */
    const out = {};
    for (const [kind, named] of counts) {
      if (this.kinds.get(kind) === undefined) continue;
      for (const [name, count] of named) out[`${kind}.${name}`] = { ...count };
    }
    return out;
  }
}

/** @type {(doc: Doc) => DocState|'failed'} */
const state_or_failed = (doc) => { try { return doc.state; } catch { return 'failed'; } };

/** @type {(doc: Doc) => boolean} */
const doc_has_data = (doc) => world.withoutRecording(() => doc.has_data());

// The ceiling warning: the count, the ceiling and the three kinds with the most docs.
/** @param {{docs: number, ceiling: number, counts: Record<string, number>}} store */
function ceiling_warning({ docs, ceiling, counts }) {
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 3);
  return `${docs} docs, past the ceiling of ${ceiling}: ${top.map(([kind, n]) => `${kind} ${n}`).join(', ')}`;
}

const FACTS = new Set(['cached', 'handover', 'live', 'subscribed', 'deriving', 'error', 'unreachable', 'jobs', 'held', 'tentative', ...DOC_FIELDS]);

// Call `fn`, turning a synchronous throw into a rejection.
/**
 * @template T
 * @param {() => T|Promise<T>} fn
 * @returns {Promise<T>}
 */
function call(fn) {
  try { return Promise.resolve(fn()); } catch (thrown) { return Promise.reject(thrown); }
}

// An action's failure as the doc's action error: its own class when it names one, else internal.
/**
 * @param {unknown} thrown
 * @returns {DocError}
 */
function action_error(thrown) {
  const named = /** @type {{class?: ErrorClass, why?: string, message?: string}} */ (thrown);
  if (thrown !== null && typeof thrown === 'object' && ERROR_CLASSES.includes(/** @type {ErrorClass} */ (named.class))) {
    return gad_error(named.class, named.why || named.message || named.class, 'action');
  }
  return gad_error('internal', thrown instanceof Error ? thrown.message : String(thrown), 'action');
}

/**
 * Internal to Gad's modules. Tell a traced store that `doc` was written, from
 * inside the writer's transaction: the reruns it wakes are put down to it.
 * @param {Doc} doc
 */
export function report_change(doc) {
  book_of(doc)?.store.trace?.changed(doc);
}

// Write latched field `key` and report it and its doc as one change.
/**
 * @param {Doc} doc
 * @param {string} key
 * @param {unknown} value
 */
function write_latched(doc, key, value) {
  transaction(() => {
    doc[key] = value;
    book_of(doc).store.trace?.changed(doc, key);
    report_change(doc);
  });
}

// Add, replace or (with `undefined`) remove job `id` in `doc.jobs`.
/**
 * @param {Doc} doc
 * @param {string} id
 * @param {Job|undefined} job
 */
function write_job(doc, id, job) {
  transaction(() => {
    const jobs = { ...world.withoutRecording(() => doc.jobs) };
    if (job === undefined) delete jobs[id];
    else jobs[id] = Object.freeze(job);
    doc.jobs = Object.freeze(jobs);
    report_change(doc);
  });
}

/** @type {(doc: Doc) => boolean} */
const has_delete_job = (doc) => Object.values(doc.jobs).some((job) => job.kind === 'delete');

/**
 * Whether an action may run on `docs` now: `''`, or the first reason it may
 * not. It reads the facts, never the shown state: the page's travel lock, no
 * data, `cached`, not `live`, an owner the hub cannot reach, the source's `not_live`, a source error, the doc's lock (its own, its
 * kind's, `denied`), a delete job on it or on an ancestor reached through a
 * relation declared `ancestor`, and a `held` row. A reconnect alone, a source
 * re-deriving, an update job and an action's own error stop nothing.
 * @param {...Doc} docs
 * @returns {string}
 */
export function can_act(...docs) {
  for (const doc of docs) {
    const reason = act_reason(doc);
    if (reason) return reason;
  }
  return '';
}

/**
 * @param {Doc} doc
 * @returns {string} why no action may run on the doc, or `''` when one may
 */
function act_reason(doc) {
  // Before anything returns: a reader of the reason alone is to learn that a deleted doc came back.
  if (!has_no_source(doc)) read_held(doc);
  const page = doc.store?.page.lock;
  if (page) return page.why || 'the page is moving';
  if (has_no_source(doc)) return 'it has no source';
  if (doc.gone) return 'it is gone';
  if (doc.data === undefined) return 'it is not read yet';
  if (doc.cached) return 'it is drawn from memory and not yet confirmed';
  if (!doc.live) return 'it is not live';
  if (doc.unreachable) return `its source is unreachable: ${doc.unreachable.why || 'source unreachable'}`;
  if (doc.not_live) return `its source cannot keep it live: ${doc.not_live.why || 'not live'}`;
  const error = doc.error;
  if (error && error.from !== 'action' && !ERROR_POLICY[error.class]?.locks) return `it could not be read: ${error.why}`;
  const lock = doc.lock_reason;
  if (lock) return lock;
  if (has_delete_job(doc)) return 'it is being deleted';
  const ancestor = ancestor_lock(doc, new Set([doc]));
  if (ancestor) return ancestor;
  if (doc.held) return doc.held.why || 'it changed under the pointer';
  return '';
}

// A delete job on an ancestor, followed through relations declared `ancestor`.
/**
 * @param {Doc} doc
 * @param {Set<Doc>} seen
 * @returns {string} why an ancestor locks the doc, or `''` when none does
 */
function ancestor_lock(doc, seen) {
  for (const [field, spec] of Object.entries(relations_of(doc.constructor))) {
    if (!spec.ancestor) continue;
    // The relation asks for every referent but answers `undefined` while any lacks data,
    // and one without data may still have a delete job: so each is taken by its key.
    if (doc[field] === null || doc.data === undefined) continue;
    // A relation that is not `null` over held data names keys.
    const keys = /** @type {Iterable<string>} */ (relation_keys(spec, /** @type {Record<string, unknown>} */ (doc.data)[field]));
    for (const key of keys) {
      const up = /** @type {Store} */ (doc.store).peek(spec.kind, key);
      if (seen.has(up)) continue;
      seen.add(up);
      if (has_delete_job(up)) return `its ${field} ${up.key} is being deleted`;
      const further = ancestor_lock(up, seen);
      if (further) return further;
    }
  }
  return '';
}

/**
 * A kind's relations as the hub reads them: `{field: {kind, many, push,
 * ancestor}}`, `push` true unless declared false, `ancestor` (a delete job on
 * the referent locks this doc's actions) false unless declared true, frozen.
 * @param {typeof Doc} Kind
 * @returns {Readonly<Record<string, Relation>>}
 */
export function relations_of(Kind) {
  /** @type {Record<string, Relation>} */
  const out = {};
  for (let k = Kind; k && k !== Doc; k = Object.getPrototypeOf(k)) {
    if (!Object.hasOwn(k, 'relations')) continue;
    for (const [field, spec] of Object.entries(k.relations)) {
      out[field] ??= Object.freeze({ kind: spec.kind, many: spec.many === true, push: spec.push !== false, ancestor: spec.ancestor === true });
    }
  }
  return Object.freeze(out);
}

// The two properties an engine observable answers itself, whatever its class
// defines: a read of the doc never gives what a getter of either name computes
// (test/engine-facts.test.mjs).
const ENGINE_NAMES = new Set(['cascadeMetadataObject', 'cascadeTimelinesObject']);

// The static groups of a kind, each with what installs it: `register` installs
// these, and `declared_names` lists their names for the name checks.
const INSTALLERS = { computed: install_computed, prepared: install_prepared, relations: install_relations };
/** @typedef {keyof typeof INSTALLERS} Group */

/**
 * Internal to Gad's modules. The computed, prepared and relation names a kind
 * and its base kinds declare: one list of `[group, name]` for each class below
 * `Doc`, the kind's own first.
 * @param {typeof Doc} Kind
 */
export function declared_names(Kind) {
  /** @type {[Group, string][][]} */
  const levels = [];
  for (let level = Kind; level && level !== Doc; level = Object.getPrototypeOf(level)) {
    /** @type {[Group, string][]} */
    const names = [];
    for (const group of /** @type {Group[]} */ (Object.keys(INSTALLERS))) {
      if (!Object.hasOwn(level, group)) continue;
      for (const name of Object.keys(level[group])) names.push([group, name]);
    }
    levels.push(names);
  }
  return levels;
}

// One name is one value: computed, prepared and relation names may not meet, in one class or
// along its chain, nor shadow what Doc itself defines or stores, or take a name the engine keeps.
/** @param {typeof Doc} Kind */
function check_names(Kind) {
  /** @type {Map<string, Group>} */
  const seen = new Map();
  const bases = [...base_prototypes].filter((base) => base.isPrototypeOf(Kind.prototype));
  // A library base's stored fields are own properties its constructor sets, on no prototype.
  const stored = [Doc.prototype, ...bases].map((owner) => [owner, new owner.constructor('')]);
  for (const [group, name] of declared_names(Kind).flat()) {
    const other = seen.get(name);
    if (other !== undefined && other !== group) throw new TypeError(`${Kind.kind}.${name} is both ${other} and ${group}`);
    if (ENGINE_NAMES.has(name)) throw new TypeError(`${Kind.kind}.${name} is a name the engine keeps for its own bookkeeping`);
    // Only a computed `data` may replace Doc's getter: it makes a derived doc.
    if (!(name === 'data' && group === 'computed') && name in Doc.prototype) throw new TypeError(`${Kind.kind}.${name} shadows Doc's own ${name}`);
    for (const base of bases) {
      if (Object.hasOwn(base, name)) throw new TypeError(`${Kind.kind}.${name} shadows ${base.constructor.name}'s own ${name}`);
    }
    for (const [owner, fields] of stored) {
      if (Object.hasOwn(fields, name)) throw new TypeError(`${Kind.kind}.${name} shadows ${owner.constructor.name}'s own ${name}`);
    }
    seen.set(name, group);
  }
}

// A getter on `Kind`'s prototype for each entry of one of its static groups, each a function.
/**
 * @param {typeof Doc} Kind the class whose own group is installed
 * @param {string} registered the kind being registered, which `Kind` may be a base of
 * @param {Record<string, (this: Doc) => unknown>} group
 * @param {(name: string, fn: (this: Doc) => unknown) => (this: Doc) => unknown} getter
 */
function install_getters(Kind, registered, group, getter) {
  for (const [name, fn] of Object.entries(group)) {
    if (typeof fn !== 'function') throw new TypeError(`${registered}.${name} is not a function`);
    Object.defineProperty(Kind.prototype, name, { configurable: true, get: getter(name, fn) });
  }
}

// A static prepared entry is a getter that asks for the prepared value.
/**
 * @param {typeof Doc} Kind
 * @param {string} registered
 */
function install_prepared(Kind, registered) {
  install_getters(Kind, registered, Kind.prepared,
    (name, fn) => /** @this {Doc} */ function () { return this.prepared(name, fn); });
}

// A relation is a lazy computed over the keys in `data[field]`: the referent
// doc, or a frozen array of them, `undefined` while data or any referent is
// missing and `null` when the field holds no key. Every referent is read
// before it decides.
/**
 * @param {typeof Doc} Kind
 * @param {string} registered
 */
function install_relations(Kind, registered) {
  for (const [field, spec] of Object.entries(Kind.relations)) {
    if (typeof spec?.kind !== 'string') throw new TypeError(`${registered}.${field} names no kind`);
    Object.defineProperty(Kind.prototype, field, {
      configurable: true,
      /** @this {Doc} */
      get() {
        try {
          const data = this.data;
          if (data === undefined) return undefined;
          const keys = relation_keys(spec, data[field]);
          if (keys === null) return null;
          const read = () => {
            if (spec.many) return this.store.gather(spec.kind, keys);
            const [key] = keys;
            const doc = this.store.doc(spec.kind, key);
            return doc.data === undefined ? undefined : doc;
          };
          const reader = traced && this.store.trace ? frame() : null;
          return reader ? within({ ...reader, path: [...reader.path, label_of(this, field)] }, read) : read();
        } catch (thrown) {
          throw with_provenance(thrown, { label: label_of(this, field) });
        }
      },
    });
  }
}

// A computed value is a getter that records what it reads and caches nothing:
// lazy, run on each read, its readers told on any change of an input (no
// cutoff; that is a prepared value's, stage 3). A throw is rethrown with
// `kind#key.name` appended to its provenance, so a chain reads as a path.
/**
 * @param {typeof Doc} Kind the class whose own `computed` is installed
 * @param {string} registered the kind being registered, which `Kind` may be a base of
 */
function install_computed(Kind, registered) {
  install_getters(Kind, registered, Kind.computed, (name, fn) => {
    computed_counts_of(registered, name);
    return /** @this {Doc} */ function () {
      // The counts of the doc's own kind: several kinds may inherit this getter.
      const counts = computed_counts_of(world.withoutRecording(() => this.kind), name);
      if (!inspecting) counts.reads++;
      try {
        return fn.call(this);
      } catch (thrown) {
        if (!inspecting) counts.errors++;
        throw with_provenance(thrown, { label: label_of(this, name) });
      }
    };
  });
}
