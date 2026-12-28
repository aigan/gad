// The doc: one engine observable per (kind, key), `observable(new Kind(key))`,
// holding Gad's three versions of its data and the facts its state is derived
// from, with the kind's computed and prepared values and its relations on the
// same object. The store (store.mjs) makes each doc once and keeps its subscription
// while observed and until idle eviction. guide/stack.html shows where the
// doc and the store sit among Gad's parts; guide/01-doc-and-draw.html and
// guide/04-waiting-for-data.html show them running.
//
// @tt-about gad-doc
import { world, deep_freeze, reads_of, detached, recording } from './engine.mjs';
import { traced, frame, within } from './trace.mjs';
import { UPDATING_AFTER_MS, relation_keys } from './wire.mjs';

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
 * @typedef {{handle: ReturnType<typeof detached>|null, checking: boolean, latched: boolean,
 *   follow?: ReturnType<import('./trace.mjs').Trace['follow']>, inputs?: {object: Doc, key: string}[], awaited?: boolean,
 *   rewired: {count: number}}} PreparedEntry
 */
/**
 * @typedef {{store: import('./store.mjs').Store, local: boolean, timer: ReturnType<typeof setTimeout>|null, held: boolean, checking: boolean,
 *   views?: number, prepared: Map<string, PreparedEntry>, queue: Promise<unknown>, answered: Map<string, () => void>,
 *   surprises: Set<string>}} Book
 */
/** @typedef {{reads: number, errors: number}} ComputedCounts */
/** @typedef {{starts: number, runs: number, errors: number, teardowns: number}} PreparedCounts */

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
  if (why === undefined) throw new TypeError(`a ${error_class} error needs a why`);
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
export const book_of = (doc) => {
  const record = untrackedMeta(doc).gad;
  return record?.store === undefined ? undefined : record;
};
// Whether the doc is subscribed and not among the unused ones: a read of it has nothing to do.
/** @type {(doc: Doc, book: Book) => boolean} */
export const in_use = (doc, book) => book.held && !book.store.idle.has(doc);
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

/** @type {(entry?: {latched?: boolean, follow?: PreparedEntry['follow']}) => PreparedEntry} */
// `rewired` counts when the value reads other inputs, equal result or not, or is torn down. It is
// observed, and kept in the entry, which is beside the doc and not on it.
const new_entry = ({ latched = false, follow } = {}) => ({ handle: null, checking: false, latched, follow,
  rewired: observable({ count: 0 }) });

// The field of a doc that holds its prepared or latched value `name`, and the
// name such a field holds the value of, or null for any other field.
/** @type {(name: string) => string} */
const prepared_key = (name) => `$${name}`;
/** @type {(key: string|symbol|null) => string|null} */
const prepared_name = (key) => (typeof key === 'string' && key.startsWith('$') ? key.slice(1) : null);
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
export const computed_counts = new Map();
/** @type {Map<string, Map<string, PreparedCounts>>} */
export const prepared_counts = new Map();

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

// Live and not from a cache.
/** @type {(doc: {live: boolean, cached: boolean}) => boolean} */
const live_uncached = (doc) => doc.live && !doc.cached;

/**
 * Whether a doc holds data that is live and not from a cache: what a latch may take.
 * A derived doc does once it has data and the docs its data reads do, a collection
 * among them also with its membership alone. A reader of the answer holds
 * the doc while it waits. A plain object with a doc's facts is judged by them alone.
 * @param {Doc | {live: boolean, cached: boolean, data: unknown}} doc
 */
export const fresh = (doc) => {
  if (!(doc instanceof Doc)) return live_uncached(doc) && doc.data !== undefined;
  const mode = mode_of(doc);
  mode.hold(doc);
  return mode.current(doc) && doc.data !== undefined;
};

/**
 * The id a store keys its docs by, `kind#key`.
 * @param {Ref} ref
 */
export const doc_id = ({ kind, key }) => {
  if (kind === undefined) throw new TypeError('a doc needs a kind');
  if (key === undefined) throw new TypeError(`a ${kind} doc needs a key`);
  return `${kind}#${key}`;
};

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
    if (key === undefined) throw new TypeError('a doc needs a key');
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
  get stale_reason() { return mode_of(this).stale_reason(this); }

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
    if (patch === undefined) throw new TypeError(`${this.id}: stage needs a patch`);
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
    if (name === undefined) return Promise.reject(new TypeError(`${this.id}: action needs a name`));
    const mode = mode_of(this);
    if (!mode.sourced) return Promise.reject(new Error(`${this.id}: a ${mode.name} doc has no source and refuses action ${name}`));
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
    if (name === undefined) throw new TypeError(`${this.id}: prepared needs a name`);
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
   * is live and uncached (a derived doc: while it is `fresh`), held until `latch_set` replaces it, whether or not
   * anything still reads it. An `fn` that reads other docs returns `undefined`
   * until they are `fresh`. Written from its own detached repeater, never from
   * the reader's recording; it stops once it has latched.
   * @template T
   * @param {string} name
   * @param {(this: Doc) => T|undefined} fn
   * @returns {T|undefined}
   */
  latch(name, fn) {
    if (name === undefined) throw new TypeError(`${this.id}: latch needs a name`);
    if (fn === undefined) throw new TypeError(`${this.id}: latch needs a callback`);
    const book = book_of(this);
    if (book === undefined) return undefined;
    const doc = this;
    return started_value(this, name, ({ entry, label }) => {
      const key = prepared_key(name);
      return () => {
        if (entry.latched) return;
        // Before anything returns: the latch holds the doc while it waits, when no one else reads it.
        const mode = mode_of(doc);
        mode.hold(doc);
        let value;
        try {
          // A value that cannot be frozen fails like one `fn` threw.
          if (mode.current(doc)) value = deep_freeze(fn.call(doc));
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
    if (name === undefined) throw new TypeError(`${this.id}: latch_set needs a name`);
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
    if (name !== null) check_prepared(this, name);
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
      entry.handle = detached_reader(doc, name, { label, entry, run: start({ entry, label }) });
    } catch (thrown) {
      // A latch whose subscribe threw: no entry is left, so the next read starts it again.
      book.prepared.delete(name);
      book.store.followed.delete(entry);
      throw thrown;
    }
    check_prepared(doc, name);
  } else if (!inspecting) bring_up_to_date(book.prepared.get(name), new Set());
  const value = doc[prepared_key(name)];
  if (value instanceof Failed) rethrow(value.error);
  return value;
}

// Rerun now what waits for its rerun: a reader that the same write woke may run first, and would
// take the old result. The values this one read go before it, since their results may invalidate it.
// Inside a transaction nothing reruns yet, and the old result stands until it ends.
/**
 * @param {PreparedEntry} entry
 * @param {Set<PreparedEntry>} seen two prepared values may read each other
 */
function bring_up_to_date(entry, seen) {
  // No handle: still in its first run, or latched.
  if (entry.handle === null || seen.has(entry)) return;
  seen.add(entry);
  for (const { object, key } of entry.inputs) {
    const name = prepared_name(key);
    const read = name === null ? undefined : book_of(object)?.prepared.get(name);
    if (read !== undefined) bring_up_to_date(read, seen);
  }
  const { repeater } = entry.handle;
  // Through `reads_of`: the rerun records what it reads also when the caller has paused recording.
  const { error } = reads_of(() => world.refreshIfNeeded(repeater));
  if (error !== undefined) throw error;
}

// The teardown check of a prepared value, queued in its doc's store to run after the flush, as the release check.
/**
 * @param {Doc} doc
 * @param {string} name
 */
function check_prepared(doc, name) {
  const { store, prepared } = book_of(doc);
  const entry = prepared.get(name);
  if (entry === undefined || entry.latched) return;
  store.queue_check(entry, () => {
    const key = prepared_key(name);
    if (entry.latched || world.hasObservers(doc, key)) return;
    stop(store, entry);
    prepared.delete(name);
    count_teardown(doc, name);
    transaction(() => {
      delete doc[key];
      count_rewired(entry);
    });
  });
}

// The repeater of a prepared or latched value, its runs followed when the store traces.
/**
 * @param {Doc} doc
 * @param {string} name
 * @param {{label: string, entry: PreparedEntry, run: () => void}} reader
 */
function detached_reader(doc, name, { label, entry, run }) {
  const { follow } = entry;
  if (follow !== undefined) book_of(doc).store.followed.add(entry);
  const handle = detached(label, () => {
    if (follow === undefined) run();
    else follow.run(run);
    // The first run has no handle yet: what it read is taken below.
    if (entry.handle === null) return;
    follow?.saw(entry.handle.repeater);
    note_inputs(entry, entry.handle.repeater);
  });
  follow?.saw(handle.repeater);
  entry.inputs = inputs_of(handle.repeater);
  return handle;
}

// Whether `some_input` walks on from a read: that of a doc's data, or of a prepared or latched value.
/** @type {(read: {object: object, key: string|symbol|null}) => read is {object: Doc, key: string}} */
const is_input_read = (read) => read.object instanceof Doc && (read.key === 'doc_db' || prepared_name(read.key) !== null);

// The reads of a repeater that `some_input` walks on from.
/** @type {(repeater: object) => {object: Doc, key: string}[]} */
const inputs_of = (repeater) => /** @type {{object: Doc, key: string}[]} */ (world.sourcesOf(repeater).filter(is_input_read));

// After a rerun. An equal result wakes no reader, so a change of inputs is written beside it,
// as is the end of a wait that a caller saw: a caller that walked through this value walks again.
/**
 * @param {PreparedEntry} entry
 * @param {object} repeater
 */
function note_inputs(entry, repeater) {
  const inputs = inputs_of(repeater);
  const before = entry.inputs;
  entry.inputs = inputs;
  const { awaited } = entry;
  entry.awaited = false;
  if (!awaited && before.length === inputs.length && inputs.every(({ object, key }, i) => object === before[i].object && key === before[i].key)) return;
  count_rewired(entry);
}

// Read unrecorded: the repeater that writes the count must not depend on it.
/** @param {PreparedEntry} entry */
function count_rewired(entry) {
  entry.rewired.count = world.withoutRecording(() => entry.rewired.count) + 1;
}

/**
 * Internal to Gad's modules. The cause of the last run of prepared or latched value `name` of a traced store's `doc`.
 * @param {Doc} doc
 * @param {string} name
 */
export function prepared_cause(doc, name) {
  if (name === undefined) throw new TypeError('prepared_cause needs a name');
  return book_of(doc)?.prepared.get(name)?.follow?.cause;
}

/**
 * @param {import('./store.mjs').Store} store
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

// Count the teardown of prepared value `name` of `doc`.
/**
 * @param {Doc} doc
 * @param {string} name
 */
function count_teardown(doc, name) {
  const counts = prepared_counts.get(doc.kind)?.get(prepared_count_name(name));
  if (counts !== undefined) counts.teardowns++;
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
  if (key === undefined) throw new TypeError('label_read needs a key');
  return `${name_of(object)}.${String(key)}`;
}

// Raised while a developer's view reads (`inspect`): a read then loads and starts nothing.
export let inspecting = 0;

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

/** @type {(() => void)|undefined} */
let note_missing_doc;

/**
 * Read one formatter row. A missing doc makes the whole result unavailable,
 * even if the kind catches the exception from the lookup.
 * @template T
 * @param {() => T} read
 * @returns {T|undefined}
 */
export function inspect_held_value(read) {
  const outer = note_missing_doc;
  let missing = false;
  note_missing_doc = () => { missing = true; };
  try {
    const value = inspect(read);
    return missing ? undefined : value;
  } catch (thrown) {
    if (!missing) throw thrown;
    return undefined;
  } finally {
    note_missing_doc = outer;
  }
}

/** Stop a formatter row before the store constructs a doc it does not hold. */
export function require_held_doc() {
  if (note_missing_doc === undefined) return;
  note_missing_doc();
  throw new Error('an inspected value needs a doc the store does not hold');
}

/** @param {Doc} doc */
export function has_no_source(doc) {
  return !mode_of(doc).sourced;
}

/** @type {(doc: Doc) => boolean} */
const is_local = (doc) => book_of(doc)?.local === true;

// Hooks read by `derive_state` and the getters it uses. A formatter can read
// state in its header only when these come from Gad's base classes.
const STATE_HOOKS = ['state', 'data', 'store', 'takes_members', 'has_data', 'lock_reason', 'kind_lock', 'membership_changed'];

/** @param {Doc} doc */
export function state_uses_kind(doc) {
  for (let owner = doc; owner !== Doc.prototype && !base_prototypes.has(owner); owner = Object.getPrototypeOf(owner)) {
    if (STATE_HOOKS.some((name) => Object.hasOwn(owner, name))) return true;
  }
  return doc.constructor.derived;
}

// The order of `STATES`. `delay` hides the `updating` of an announced handover and a `loading` that have not
// waited yet: loading then shows as initiating, the other as the row below.
/**
 * @param {Doc} doc
 * @param {boolean} delay
 * @returns {DocState}
 */
function derive_state(doc, delay) {
  const mode = mode_of(doc);
  // Before anything returns: a reader of the state alone is to learn that a missing or deleted doc came back.
  mode.hold(doc);
  const error = doc.error;
  const error_state = error && error.from !== 'action' ? ERROR_POLICY[error.class]?.state : undefined;
  if (error_state !== undefined) return error_state;
  if (doc.gone) return 'deleted';
  if (has_delete_job(doc)) return 'deleting';
  const update_job = Object.keys(doc.jobs).length > 0;
  if (doc.data === undefined && !(doc.takes_members && doc.has_data())) return mode.no_data(doc, delay);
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

// What differs by where a doc's data comes from. `sourced`: a source sends it, so the doc takes
// actions. `hold`: what a read of the doc's facts does to hold it. `current`: its data may be
// latched. `stale_reason`: why held data is stale. `no_data`: the state with none. `waits`: the doc times
// a delay of its own. `is_input`: a derived doc that reads it waits for that delay. A local doc's
// load runs from when it is made; a derived doc's is that of the docs it reads. An action's error
// ends no load.
/**
 * @typedef {{name: string, sourced: boolean, hold: (doc: Doc) => void, current: (doc: Doc) => boolean,
 *   stale_reason: (doc: Doc) => string, no_data: (doc: Doc, delay: boolean) => DocState,
 *   waits: (doc: Doc) => boolean, is_input: boolean}} SourceMode
 */
/** @type {Record<'derived'|'local'|'sourced', SourceMode>} */
const SOURCE_MODES = {
  derived: {
    name: 'derived',
    sourced: false,
    hold: () => {},
    // Every input is read as held, so a latch that waits keeps each one subscribed. The data is
    // read in the caller's recording too, so that it reruns when the data reads other inputs.
    current: (doc) => {
      // A throw waits until the inputs are current: the walk below looks at what was read up to it.
      try { void doc.data; } catch {}
      let current = true;
      some_input(doc, (input) => {
        read_held(input);
        // An input that is live before its data came gives a default at most. `has_data`, not
        // `data`: a collection may hold its membership alone.
        current &&= input.has_data() && live_uncached(input);
        return false;
      }, () => { current = false; }); // a value that awaits its rerun holds the old inputs' result
      // Such inputs may still give no data. Data that throws over them throws here, to the caller.
      return current && doc.data !== undefined;
    },
    stale_reason: () => '',
    no_data: (doc, delay) => (delay && input_in_delay(doc) ? 'initiating' : 'loading'),
    waits: () => false,
    is_input: false,
  },
  local: {
    name: 'local',
    sourced: false,
    hold: () => {},
    current: live_uncached,
    stale_reason: () => '',
    no_data: (doc, delay) => (delay ? 'initiating' : 'loading'),
    waits: () => true,
    is_input: true,
  },
  sourced: {
    name: 'sourced',
    sourced: true,
    hold: read_held,
    current: live_uncached,
    stale_reason: (doc) => {
      if (doc.doc_db === undefined) return '';
      if (doc.unreachable) return doc.unreachable.why || 'source unreachable';
      if (doc.not_live) return doc.not_live.why || 'not live';
      const error = doc.error;
      if (error !== null && error.from !== 'action') return error.why || error.class;
      if (!doc.live) return 'not live';
      return '';
    },
    no_data: (doc, delay) => {
      const error = doc.error;
      const link = doc.store?.net.link;
      if ((error && error.from !== 'action') || link === 'down' || doc.not_live) return 'unavailable';
      if (!doc.subscribed || link !== 'up') return 'initiating';
      return delay ? 'initiating' : 'loading';
    },
    waits: (doc) => doc.subscribed && (!doc.error || doc.error.from === 'action'),
    is_input: true,
  },
};

/** @param {Doc} doc */
function mode_of(doc) {
  if (doc.constructor.derived) return SOURCE_MODES.derived;
  return is_local(doc) ? SOURCE_MODES.local : SOURCE_MODES.sourced;
}

// Whether a doc is waiting on a load or the hub that comes after an announced stop, which is
// what the delay times.
/** @param {Doc} doc */
export function waits(doc) {
  if (doc.cached && doc.handover) return true;
  if (doc.doc_db !== undefined || doc.gone) return false;
  return mode_of(doc).waits(doc);
}

// Whether `test` holds for a doc that derived `doc`'s data reads, itself or through a prepared
// value. What the walk and `test` read is recorded by the caller. `pending` is called for each
// prepared or latched value on the way that awaits its rerun; the caller is told when it has rerun.
/** @type {(doc: Doc, test: (input: Doc) => boolean, pending?: () => void) => boolean} */
function some_input(doc, test, pending) {
  /** @type {Set<NonNullable<PreparedEntry['handle']>>} */
  const seen = new Set(); // two prepared values may read each other
  /** @type {(reads: {object: object, key: string|symbol|null}[]) => boolean} */
  const found = (reads) => reads.some((read) => {
    if (!is_input_read(read)) return false;
    const { object, key } = read;
    if (key === 'doc_db') return test(object);
    const name = /** @type {string} */ (prepared_name(key));
    const entry = book_of(object)?.prepared.get(name);
    if (entry) void entry.rewired.count; // recorded: the caller reruns when the value reads other inputs
    if (!entry?.handle || seen.has(entry.handle)) return false;
    seen.add(entry.handle);
    // The read of the value brought it up to date, except inside a transaction: it then has no
    // sources until its rerun, and its last run's inputs stand for them.
    const sources = world.sourcesOf(entry.handle.repeater);
    if (sources.length > 0 || entry.inputs.length === 0) return found(sources);
    entry.awaited = true;
    pending?.();
    return found(entry.inputs);
  });
  return found(reads_of(() => doc.data).reads);
}

// Whether a doc that derived `doc`'s data waits for is still inside its own delay. A reader of
// this is told when that doc's shown state changes.
/** @param {Doc} doc */
function input_in_delay(doc) {
  return some_input(doc, (input) => mode_of(input).is_input && input.doc_db === undefined && input.shown_state === 'initiating');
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
  const mode = mode_of(doc);
  // Before anything returns: a reader of the reason alone is to learn that a deleted doc came back.
  mode.hold(doc);
  const page = doc.store?.page.lock;
  if (page) return page.why || 'the page is moving';
  if (!mode.sourced) return 'it has no source';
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
      const up = /** @type {import('./store.mjs').Store} */ (doc.store).peek(spec.kind, key);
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
  if (Kind === undefined) throw new TypeError('relations_of needs a kind');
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

// The static groups of a kind, each with what installs it: `install_kind` installs
// these, and `declared_names` lists their names for the name checks.
const INSTALLERS = { computed: install_computed, prepared: install_prepared, relations: install_relations };
/** @typedef {keyof typeof INSTALLERS} Group */

/**
 * Internal to Gad's modules. Check a kind's names and put its getters on its prototypes.
 * @param {typeof Doc} Kind
 */
export function install_kind(Kind) {
  check_names(Kind);
  // Each class's own statics go on its own prototype, so a subclass inherits and overrides as JavaScript does.
  for (let level = Kind; level !== Doc; level = Object.getPrototypeOf(level)) {
    for (const [group, install] of Object.entries(INSTALLERS)) {
      if (Object.hasOwn(level, group)) install(level, Kind.kind);
    }
  }
}

/**
 * Internal to Gad's modules. The computed, prepared and relation names a kind
 * and its base kinds declare: one list of `[group, name]` for each class below
 * `Doc`, the kind's own first.
 * @param {typeof Doc} Kind
 */
export function declared_names(Kind) {
  if (Kind === undefined) throw new TypeError('declared_names needs a kind');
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
// missing and `null` when loaded data supplies no key or list. It reads every
// referent before deciding.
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
          const keys = relation_keys(spec, data?.[field]);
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
