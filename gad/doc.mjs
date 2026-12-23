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

const { observable, transaction, untrackedMeta } = world;

/** How long a read or a load runs before it shows: the one delay. */
export const UPDATING_AFTER_MS = 1000;

/** The doc states in precedence order: a doc's `state` is the first of them that holds. */
export const STATES = Object.freeze(['missing', 'deleted', 'deleting', 'unavailable', 'initiating',
  'loading', 'locked', 'flux', 'updating', 'changed', 'normal']);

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

/** The classes of a doc's `error`. Only `transient` is retried. */
export const ERROR_CLASSES = Object.freeze(['not_found', 'denied', 'transient', 'internal']);

/** A doc error `{class, why}`, deep-frozen; `from: 'action'` marks an action's own failure. */
export function gad_error(error_class, why, from) {
  if (!ERROR_CLASSES.includes(error_class)) throw new TypeError(`unknown error class ${error_class}`);
  return deep_freeze(from === undefined ? { class: error_class, why } : { class: error_class, why, from });
}

/** Whether an error may be retried: only a `transient` one. */
export const retryable = (error) => error?.class === 'transient';

const EMPTY = Object.freeze({});

// What Gad keeps per observable that no reader may depend on lives in the engine's
// untracked record, under the one name `gad`: a property on the observable,
// Symbol-keyed or not, would rerun its readers, and the record sits beside it.
// It throws for an object that is not observable.
export const gad_of = (object) => (untrackedMeta(object).gad ??= {});
// A doc's book, the store's part of that record: its store, whether it is local,
// its delay timer, whether the source holds it (`held`), whether a release check
// is queued, and its prepared values. Undefined for a doc no store made.
const book_of = (doc) => {
  const record = untrackedMeta(doc).gad;
  return record?.store === undefined ? undefined : record;
};
// Whether the doc is subscribed and not among the unused ones: a read of it has nothing to do.
const in_use = (doc, book) => book.held && !book.store.idle.has(doc);
// A draw or a computed value reads `doc`: it is subscribed when it is not already.
const read_in_use = (doc) => {
  if (!recording() || inspecting) return;
  const book = book_of(doc); // not `doc.store`, which is recorded and costs a read of its own
  if (book !== undefined && !in_use(doc, book)) book.store.watched(doc);
};
// `queue` chains the doc's queued actions (`save()`, `{queue: true}`), each sent once the
// queued one before it settled; an action without `queue` is sent at once;
// `answered` holds, per job, what settles it on the next applied version.
// `surprises` holds the version keys of the surprises since the doc was last acknowledged.
const new_book = (store, local) => ({ store, local, timer: null, held: false, checking: false, prepared: new Map(),
  queue: Promise.resolve(), answered: new Map(), surprises: new Set() });

/** How many answered action versions a store remembers, to tell an own change from a surprise. */
export const ANSWERED_KEPT = 256;

// A version's key for matching: a doc's version carries no owner, and a `ver_base` names one
// run of one owner.
const version_key = (version) => (version ? `${version.ver_base}:${version.ver_g}` : null);

/**
 * RFC 7396 merge patch of `patch` over `target`: objects merge, `null` deletes a
 * key, anything else replaces. The result is deep-frozen and shares every
 * subtree the patch leaves as it was. A whole doc is always enough: `patch` is
 * an optimisation, to remove if it ever complicates things.
 */
export function merge_patch(target, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return deep_freeze(patch);
  const base = target !== null && typeof target === 'object' && !Array.isArray(target) ? target : EMPTY;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = merge_patch(out[key], value);
  }
  return Object.freeze(out);
}

// Library base classes whose own names a kind may not take: Doc's, and Collection's.
const base_prototypes = new Set();

/** Register a library base class whose prototype's names kinds may not shadow (collection.mjs). */
export function reserve_names(Base) { base_prototypes.add(Base.prototype); }

// Counters for stats(): plain, never observed.
const computed_counts = new Map();
const prepared_counts = new Map();

// Release and teardown checks queued in every store: what track's settled() waits for.
let all_checks = 0;

/** How many release and teardown checks are queued, in all stores, and not yet run. */
export const checks_pending = () => all_checks;

// A prepared value that threw holds one of these in its `$name`: the error,
// with this value's name appended to its provenance.
class Failed {
  constructor(error) { this.error = error; Object.freeze(this); }
}

// Rethrow a stored failure as a fresh object that inherits from it, with its own
// copy of the path, so whoever appends to it leaves the stored one as it is.
function rethrow(error) {
  const copy = Object.create(error);
  copy.provenance = [...(error.provenance ?? [])];
  throw copy;
}

// `kind#key.name`, read without recording: forming a value's name inside its reader
// must not make the doc's `key` an input of that reader.
const label_of = (doc, name) => world.withoutRecording(() => `${doc.id}.${name}`);

function with_provenance(thrown, label) {
  const error = thrown instanceof Error ? thrown : new Error(String(thrown));
  const provenance = Array.isArray(error.provenance) ? error.provenance : (error.provenance = []);
  provenance.push(label);
  return error;
}

// A doc's stream after `append` (`{stream, at, end, items, more?}`, wire rule 19): its items added
// when it continues the held one, at the held `end` of the same stream, and held from `at` otherwise.
// With `rewind`, the held stream first goes back to that many items, ending at the append's `at`:
// the answer to a resume brings again what the doc took since it sent its offset.
// Only the new items are frozen: the held ones already are.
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

/** Whether a doc holds data that is live and not from a cache: what a latch may take. */
export const fresh = (doc) => doc.live && !doc.cached && doc.data !== undefined;

/**
 * The base class of every kind. A kind sets `static kind` and may set
 * `static computed`, `static prepared` and `static relations`.
 */
export class Doc {
  static kind = 'doc';
  static computed = {};
  static prepared = {};
  static relations = {};

  constructor(key) {
    // The stored fields, own properties: the only reactive state of a doc.
    this.key = key;
    this.doc_db = undefined;
    this.doc_old = undefined;
    this.old_version = null;
    this.doc_new = undefined;
    this.acknowledged = false;
    this.version = null;
    this.live = false;
    this.subscribed = false;
    this.cached = false;
    // `cached` because a hub that said it was stopping closed the doc's connection: the one
    // `cached` whose busy mark waits for the delay. False again once the doc is confirmed.
    this.handover = false;
    this.reading = false;
    this.waited = false;
    this.deriving = false;
    this.error = null;
    this.jobs = EMPTY;
    this.flux = EMPTY;
    this.viewers = EMPTY;
    this.lock = null;
    this.not_live = null;
    // `{why}` while the hub says it cannot reach the doc's owner (wire rule 21), else null.
    this.unreachable = null;
    this.held = null;
    /** Whether the source only reserved this doc for this tab: a tentative doc, not stored until an action adds it. */
    this.tentative = false;
    this.gone = false;
    // What the doc holds of its append stream (wire rule 19), or null: `{id, at, end, items, more}`, frozen.
    this.stream = null;
  }

  /** Whether this kind's `data` is itself computed: a derived doc, with no source. */
  static get derived() {
    for (let k = this; k && k !== Doc; k = Object.getPrototypeOf(k)) {
      if (Object.hasOwn(k, 'computed') && Object.hasOwn(k.computed, 'data')) return true;
    }
    return false;
  }

  get kind() { return this.constructor.kind; }
  get store() { return book_of(this)?.store; }
  /** `kind#key`, as provenance and repeater names write it. */
  get id() { return `${this.kind}#${this.key}`; }

  /**
   * The latest version the source sent, deep-frozen: what is shown as data.
   * Reading it in a draw or a computed value subscribes the doc, as reading its
   * state does, however the reader came by it: a doc kept in a variable may
   * have been released since.
   */
  get data() {
    read_in_use(this);
    return this.doc_db;
  }

  /** A reason this doc's kind locks it, or `''`. A kind overrides it. */
  get kind_lock() { return ''; }

  /** Why the doc is locked, or `''`: its own `lock`, its kind's rule, a `denied` error. */
  get lock_reason() {
    if (this.lock) return this.lock.why || 'locked';
    const kind_lock = this.kind_lock;
    if (kind_lock) return kind_lock;
    const error = this.error;
    if (error && error.class === 'denied' && error.from !== 'action') return error.why || 'denied';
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
   * The state to show: `state`, except that a read (`reading`) and a load
   * show only once they have run `UPDATING_AFTER_MS`. Jobs, `cached` and a
   * source's `deriving` show at once, but for a `cached` that an announced
   * hub restart left (`handover`), which waits the same delay: a restart
   * shorter than it shows nothing. Gating reads the facts, never this.
   */
  get shown_state() { return derive_state(this, !this.waited); }

  /** Accept the latest version: `changed` ends, and later versions move `doc_old` again. */
  acknowledge() {
    const book = book_of(this);
    if (book) for (const key of book.surprises) book.store.surprised.get(key)?.delete(this);
    book?.surprises.clear();
    transaction(() => { this.acknowledged = true; });
  }

  /**
   * Stage a local change in `doc_new`, merged over what is already staged; never
   * shown as data. It holds only the staged fields, so a save writes no other.
   */
  stage(patch) {
    transaction(() => {
      this.doc_new = Object.freeze({ ...this.doc_new, ...deep_freeze(patch) });
    });
  }

  /** Drop the staged change. */
  unstage() {
    transaction(() => { this.doc_new = undefined; });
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
   */
  action(name, params = {}, options = {}) {
    if (has_no_source(this)) {
      const which = this.constructor.derived ? 'derived' : 'local';
      return Promise.reject(new Error(`${this.id}: a ${which} doc has no source and refuses action ${name}`));
    }
    const reason = world.withoutRecording(() => can_act(this));
    if (reason) return Promise.reject(Object.assign(new Error(`${this.id}: ${reason}`), { reason }));
    return this.store.act(this, name, params, options);
  }

  /**
   * Send the staged `doc_new` as action `name`'s params. `doc_new` stays
   * staged, never shown, until the job settles; then it is dropped if nothing
   * was staged since, and kept on a failure for a retry. It carries the version
   * the tab accepted: `old_version` while the doc is unacknowledged.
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
   */
  prepared(name, fn) {
    const book = book_of(this);
    if (book === undefined) return fn.call(this);
    let entry = book.prepared.get(name);
    if (entry === undefined) {
      if (inspecting) return undefined;
      const doc = this;
      const label = label_of(this, name);
      const counts = prepared_counts_of(this.kind, name);
      counts.starts++;
      entry = { handle: null, checking: false, latched: false, follow: book.store.trace?.follow(label) };
      book.prepared.set(name, entry);
      entry.handle = detached_reader(label, entry, () => {
        counts.runs++;
        let value;
        try { value = deep_freeze(fn.call(doc)); } catch (thrown) {
          counts.errors++;
          value = new Failed(with_provenance(thrown, label));
        }
        doc['$' + name] = value;
        book.store.trace?.changed(doc);
      });
      book.store.check_prepared(this, name);
    }
    const value = this['$' + name];
    if (value instanceof Failed) rethrow(value.error);
    return value;
  }

  /**
   * A latched value: `fn`'s first result other than `undefined` while this doc
   * is live and uncached, held until `latch_set` replaces it, whether or not
   * anything still reads it. An `fn` that reads other docs returns `undefined`
   * until they are `fresh`. Written from its own detached repeater, never from
   * the reader's recording; it stops once it has latched.
   */
  latch(name, fn) {
    const book = book_of(this);
    if (book === undefined) return undefined;
    let entry = book.prepared.get(name);
    if (entry === undefined) {
      if (inspecting) return undefined;
      const doc = this;
      const label = label_of(this, name);
      entry = { handle: null, checking: false, latched: false, follow: book.store.trace?.follow(label) };
      book.prepared.set(name, entry);
      entry.handle = detached_reader(label, entry, () => {
        if (entry.latched || !doc.live || doc.cached) return;
        let value;
        try { value = fn.call(doc); } catch (thrown) {
          doc['$' + name] = new Failed(with_provenance(thrown, label));
          return;
        }
        if (value === undefined) return;
        entry.latched = true;
        doc['$' + name] = deep_freeze(value);
        book.store.trace?.changed(doc);
        queueMicrotask(() => stop(entry));
      });
      if (!entry.latched) book.store.check_prepared(this, name);
    }
    const value = this['$' + name];
    if (value instanceof Failed) rethrow(value.error);
    return value;
  }

  /** Replace latched value `name`, as the reader's choice does, from an event handler. */
  latch_set(name, value) {
    const book = book_of(this);
    let entry = book.prepared.get(name);
    if (entry === undefined) book.prepared.set(name, entry = { handle: null, checking: false, latched: true });
    entry.latched = true;
    stop(entry);
    transaction(() => { this['$' + name] = deep_freeze(value); });
  }

  /**
   * The engine's hook, found through the proxy: the last observer of `key` has
   * gone. `key` is null when it was the last reader of the doc's inherited
   * getters and methods, which needs no check. The hook also fires while a
   * sole reader reruns, so this only queues a check that runs after the draw
   * flush.
   */
  onRemovedLastObserver(desc, key) {
    const book = book_of(this);
    if (book === undefined) return;
    if (key === 'doc_db') book.store.check_release(this);
    else if (typeof key === 'string' && key.charCodeAt(0) === 36) book.store.check_prepared(this, key.slice(1));
  }

  /**
   * Why computed value `name` is what it is: `{name, value}` or `{name,
   * error, provenance}`, and `inputs`, each `kind#key.field` it read.
   */
  explain(name) {
    const getter = Object.getOwnPropertyDescriptor(computed_owner(this, name), name).get;
    const { value, error, reads } = reads_of(() => getter.call(this));
    const out = { name: `${this.id}.${name}`, inputs: reads.filter((r) => r.stored).map(label_read) };
    if (error === undefined) out.value = value;
    else { out.error = error; out.provenance = error?.provenance ?? []; }
    return out;
  }
}

// The repeater of a prepared or latched value, its runs followed when the store traces.
function detached_reader(label, entry, run) {
  const { follow } = entry;
  if (follow === undefined) return detached(label, run);
  const handle = detached(label, () => {
    follow.run(run);
    if (entry.handle) follow.saw(entry.handle.repeater);
  });
  follow.saw(handle.repeater);
  return handle;
}

/** Internal to Gad's modules. The cause of the last run of prepared or latched value `name` of a traced store's `doc`. */
export function prepared_cause(doc, name) {
  return book_of(doc)?.prepared.get(name)?.follow?.cause;
}

function stop(entry) {
  if (entry.handle === null) return;
  entry.handle.dispose();
  entry.handle = null;
}

function prepared_counts_of(kind, name) {
  const id = `${kind}.${name.split(':')[0]}`;
  let counts = prepared_counts.get(id);
  if (counts === undefined) prepared_counts.set(id, counts = { starts: 0, runs: 0, errors: 0, teardowns: 0 });
  return counts;
}

function computed_owner(doc, name) {
  for (let p = Object.getPrototypeOf(doc); p && p !== Doc.prototype; p = Object.getPrototypeOf(p)) {
    if (Object.hasOwn(p, name) && Object.hasOwn(p.constructor.computed ?? {}, name)) return p;
  }
  throw new Error(`${doc.id}: no computed value ${name}`);
}

function label_read({ object, key }) {
  return world.withoutRecording(() => (object instanceof Doc ? `${object.id}.${key}` : `(observable).${key}`));
}

// The kinds a request feeds rather than the link (gad/request.mjs): their docs
// are never subscribed or released, and the link's state does not gate them.
const request_kinds = new Map();

/**
 * Internal to Gad's modules. Mark kind `name` as fed by requests, read through
 * `reader` (gad/request.mjs) when an action asks for its next version: a kind
 * is fed by requests or by the link, never both.
 */
export function fed_by_request(name, reader) {
  request_kinds.set(name, reader);
}

/** Whether `doc`'s kind is fed by requests (`fed_by_request`). */
export const by_request = (doc) => request_kinds.has(doc.constructor.kind);

// Raised while a developer's view reads (`inspect`): a read then loads and starts nothing.
let inspecting = 0;

/**
 * Internal to Gad's modules. Run `fn` as a view that only reads (gad/devtools.mjs):
 * it records nothing, `store.doc` neither counts nor subscribes, and a prepared
 * or latched value that has not started is `undefined` and stays unstarted.
 */
export function inspect(fn) {
  inspecting++;
  try { return world.withoutRecording(fn); } finally { inspecting--; }
}

function has_no_source(doc) {
  return book_of(doc)?.local === true || doc.constructor.derived;
}

// The order of `STATES`. `delay` hides a read-sense `updating`, the `updating` of an announced handover and a
// `loading` that have not waited yet: loading then shows as initiating, the others as the row below.
function derive_state(doc, delay) {
  const error = doc.error;
  if (error && error.class === 'not_found') return 'missing';
  if (doc.gone) return 'deleted';
  let update_job = false;
  for (const id in doc.jobs) {
    if (doc.jobs[id].kind === 'delete') return 'deleting';
    update_job = true;
  }
  const sourceless = has_no_source(doc);
  if (doc.data === undefined) {
    if (sourceless) return delay ? 'initiating' : 'loading';
    if (by_request(doc)) {
      if (error && error.from !== 'action') return 'unavailable';
      return doc.reading && !delay ? 'loading' : 'initiating';
    }
    const link = doc.store?.net.link;
    if ((error && error.from !== 'action') || link === 'down' || doc.not_live) return 'unavailable';
    if (!doc.subscribed || link !== 'up') return 'initiating';
    return delay ? 'initiating' : 'loading';
  }
  if (doc.lock_reason) return 'locked';
  if (Object.keys(doc.flux).length) return 'flux';
  if (update_job || (doc.cached && !(doc.handover && delay)) || doc.deriving || (doc.reading && !delay)) return 'updating';
  if (!doc.acknowledged && doc.doc_old !== undefined && !world.sameAsPreviousDeep(doc.doc_old, doc.doc_db)) return 'changed';
  // A collection's membership: the list it accepted against the current one.
  if (!doc.acknowledged && doc.old_members !== undefined && !world.sameAsPreviousDeep(doc.old_members, doc.members)) return 'changed';
  return 'normal';
}

// Whether a doc is waiting on a read, a load or the hub that comes after an announced stop,
// which is what the delay times.
function waits(doc) {
  if (doc.reading || (doc.cached && doc.handover)) return true;
  return doc.doc_db === undefined && doc.subscribed && !doc.gone && !doc.error;
}

/**
 * The store: registers the kinds, makes each doc once, subscribes it through
 * the source while it is observed and applies what the source sends.
 */
export class Store {
  constructor({ agent = null, source = null, ceiling = DOC_CEILING, max_idle = Infinity, idle_ms = IDLE_MS, trace = false } = {}) {
    if (typeof max_idle !== 'number' || Number.isNaN(max_idle) || max_idle < 0) {
      throw new RangeError('max_idle must be a non-negative number');
    }
    if (idle_ms !== null && (typeof idle_ms !== 'number' || Number.isNaN(idle_ms) || idle_ms < 0)) {
      throw new RangeError('idle_ms must be null or a non-negative number');
    }
    /** How many docs the store holds before `stats()` and the console warn: settable. */
    this.ceiling = ceiling;
    this.warned = null;
    /** The most unused subscriptions to keep, the one unused longest going first: no limit unless a page sets one. */
    this.max_idle = max_idle;
    /** How long an unused subscription is kept, in ms (`0` releases it after the flush, `null` never does). */
    this.idle_ms = idle_ms;
    /** Docs still subscribed that nothing uses, each with when it was last used, the longest unused first. */
    this.idle = new Map();
    this.idle_timer = null; // one for them all, set for the first of them
    /** This browser's agent: a change whose `by` differs is another agent's. */
    this.agent = agent;
    /** Where docs are subscribed: `{sub(doc), unsub(doc)}`, the link in the end. */
    this.source = source;
    /** Release and teardown checks queued and not yet run: stage 4's `settled()` waits on it. */
    this.pending_checks = 0;
    /** The link's state, `connecting`, `up` or `down`, which every doc's state reads. */
    this.net = observable({ link: 'connecting' });
    /** The page: `lock` `{why}` while it travels, which every `can_act` reads. */
    this.page = observable({ lock: null });
    this.job_ids = 0;
    // Versions this store's actions were answered with, oldest first, and the docs a surprise
    // at a version not yet answered left unacknowledged: both match an own change to a surprise.
    this.answered = new Set();
    this.surprised = new Map();
    this.kinds = new Map();
    this.docs = new Map();
    this.hits = new Map();
    this.locals = 0;
    /** The subscription trace (gad/trace.mjs), or null. */
    this.trace = trace ? new Trace() : null;
  }

  /**
   * With `trace: true`, one plain entry for each subscription that lives or
   * lived since the store was made, oldest first; else `undefined`. An entry is
   * `{id, origin, path, cause, after, round, read, sent, data, released,
   * readers, holds}`. `origin` is `'pushed'` when the hub pushed the doc before
   * this tab sent a `sub`, else `'request'`. `path` names the first reader,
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

  /** Internal to Gad's modules. What the store itself holds `doc` by. */
  holds(doc) {
    const book = book_of(doc);
    return { views: book.views ?? 0, held: book.held, checking: book.checking };
  }

  /** Internal to Gad's modules. The repeater and reader path of each followed prepared or latched value. */
  *prepared_readers() {
    for (const doc of this.docs.values()) {
      for (const { handle, follow } of book_of(doc).prepared.values()) {
        if (handle && follow) yield { repeater: handle.repeater, path: follow.path };
      }
    }
  }

  /** Register kinds: each `static computed` entry becomes a recording getter on the kind. */
  register(...kinds) {
    for (const Kind of kinds) {
      if (!(Kind.prototype instanceof Doc)) throw new TypeError(`${Kind.name} does not extend Doc`);
      if (!Object.hasOwn(Kind, 'kind')) throw new TypeError(`${Kind.name} has no static kind`);
      const known = this.kinds.get(Kind.kind);
      if (known && known !== Kind) throw new Error(`kind ${Kind.kind} is already registered`);
      check_names(Kind);
      if (Object.hasOwn(Kind, 'computed')) install_computed(Kind);
      if (Object.hasOwn(Kind, 'prepared')) install_prepared(Kind);
      if (Object.hasOwn(Kind, 'relations')) install_relations(Kind);
      this.kinds.set(Kind.kind, Kind);
    }
    return this;
  }

  /**
   * The doc of `kind` (a name or a registered class) and `key`, made once.
   * Each access is the doc's read path: it is watched, so a doc nothing holds
   * is subscribed here and released after the flush if nothing observes it.
   */
  doc(kind, key) {
    const Kind = this.kind_of(kind);
    if (inspecting) return this.peek(Kind, key);
    const id = `${Kind.kind}#${key}`;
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
   */
  gather(kind, keys) {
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
   */
  peek(kind, key) {
    const Kind = this.kind_of(kind);
    const id = `${Kind.kind}#${key}`;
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
    const counts = {};
    for (const doc of this.docs.values()) counts[doc.constructor.kind] = (counts[doc.constructor.kind] ?? 0) + 1;
    console.warn(`gad store: ${ceiling_warning(this.docs.size, this.ceiling, counts)}`);
  }

  /** A doc is being read: subscribe it when the source does not hold it, or take it back from the unused ones. */
  watched(doc) {
    const book = book_of(doc);
    if (in_use(doc, book)) return;
    if (book.local || doc.constructor.derived || by_request(doc)) return;
    if (this.idle.has(doc)) {
      this.#cancel_idle(doc);
      this.check_release(doc);
      return;
    }
    book.held = true;
    this.trace?.hold(doc);
    // Apart from the reader's recording: what the source reads to subscribe (the link reads the
    // doc's data, gone and version for a resume) would rerun the reader at the doc's first change.
    world.withoutRecording(() => this.source?.sub(doc));
    this.check_release(doc);
  }

  /** A collection view keeps its ranges live until disposed, even between draws. */
  watch_collection(doc, { push_members = true } = {}) {
    const book = book_of(doc);
    if (book.local || doc.constructor.derived || by_request(doc)) return () => {};
    const options = { push_members };
    this.trace?.hold(doc);
    this.source?.sub(doc, options);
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
  check_release(doc) {
    const book = book_of(doc);
    if (book.checking || book.local) return;
    book.checking = true;
    this.pending_checks++;
    all_checks++;
    setTimeout(() => {
      book.checking = false;
      this.pending_checks--;
      all_checks--;
      this.release(doc);
    }, 0);
  }

  /**
   * Unwatched: when nothing observes `doc_db`, keep `doc` subscribed and `live`
   * among the unused ones for `idle_ms`, or evict it at once when nothing is
   * kept (`max_idle === 0` or `idle_ms === 0`) or a collection view holds it.
   * Eviction sends `unsub` and marks held data `cached`. A doc observed again
   * is taken back or subscribed again.
   */
  release(doc) {
    const book = book_of(doc);
    if (book.local || doc.constructor.derived || by_request(doc)) return;
    if (world.hasObservers(doc, 'doc_db')) {
      this.#cancel_idle(doc);
      if (!book.held) { book.held = true; this.trace?.hold(doc); this.source?.sub(doc); }
      return;
    }
    if (!book.held) return;
    if (book.views > 0 || this.max_idle === 0 || this.idle_ms === 0) {
      this.#evict(doc);
      return;
    }
    this.#park_idle(doc);
  }

  /** Evict one unobserved doc now, sending `unsub` and marking held data `cached`. */
  evict(doc) {
    if (!doc) return false;
    const book = book_of(doc);
    if (!book || book.local || doc.constructor.derived || by_request(doc)) return false;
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

  #cancel_idle(doc) {
    this.idle.delete(doc);
    if (this.idle.size === 0) this.#stop_idle_timer();
  }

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
    }, Math.max(0, used + this.idle_ms - Date.now()));
    this.idle_timer.unref?.();
  }

  #stop_idle_timer() {
    if (this.idle_timer === null) return;
    clearTimeout(this.idle_timer);
    this.idle_timer = null;
  }

  #evict(doc) {
    this.#cancel_idle(doc);
    const book = book_of(doc);
    if (!book?.held) return;
    book.held = false;
    this.source?.unsub(doc);
    if (!book.views) this.#released(doc);
  }

  #released(doc) {
    this.trace?.released(doc);
    transaction(() => {
      doc.subscribed = false;
      doc.live = false;
      doc.handover = false; // released, not handed over: nothing is on its way to confirm it
      if (doc.doc_db !== undefined) doc.cached = true;
    });
    this.time_wait(doc);
  }

  // The teardown check of a prepared value, after the flush as the release check.
  check_prepared(doc, name) {
    const entry = book_of(doc).prepared.get(name);
    if (entry === undefined || entry.checking || entry.latched) return;
    entry.checking = true;
    this.pending_checks++;
    all_checks++;
    setTimeout(() => {
      entry.checking = false;
      this.pending_checks--;
      all_checks--;
      if (entry.latched || world.hasObservers(doc, '$' + name)) return;
      stop(entry);
      book_of(doc).prepared.delete(name);
      if (prepared_counts.has(`${doc.kind}.${name.split(':')[0]}`)) prepared_counts_of(doc.kind, name).teardowns++;
      transaction(() => { delete doc['$' + name]; });
    }, 0);
  }

  /**
   * A local doc: per-origin state that no source feeds and the store never
   * subscribes, made by its element, with `data` set here and by `apply`.
   * Not memoised: each origin has its own.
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
    return doc;
  }

  kind_of(kind) {
    const Kind = typeof kind === 'string' ? this.kinds.get(kind) : kind;
    if (Kind === undefined || this.kinds.get(Kind.kind) !== Kind) throw new Error(`kind ${kind?.kind ?? kind} is not registered`);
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
   */
  apply(doc, change) {
    const has_members = change.members !== undefined;
    if (has_members && typeof doc.apply_members !== 'function') {
      throw new TypeError(`${doc.id}: members apply only to a collection`);
    }
    const has_stream = change.append !== undefined || change.stream === null;
    const key = version_key(change.version);
    const surprise = change.by !== undefined && change.by !== this.agent && !(key !== null && this.answered.has(key));
    transaction(() => {
      const before = doc.doc_db;
      const was_acknowledged = doc.acknowledged;
      // The first version arrives acknowledged, whoever made it.
      const first = before === undefined && doc.members === undefined;
      if (change.data === undefined && change.patch === undefined && !change.gone) {
        // Membership or the version alone: the data stays as it is.
        if (!has_members && !change.version && !has_stream) throw new TypeError(`${doc.id}: a change needs data, patch, gone, members, a stream or a version`);
        // It still replaces a version: while acknowledged, the accepted one moves to what was shown.
        if (was_acknowledged && before !== undefined) { doc.doc_old = before; doc.old_version = doc.version; }
      } else if (change.gone) {
        if (before !== undefined) { doc.doc_old = before; doc.old_version = doc.version; }
        doc.doc_db = undefined;
        doc.gone = true;
        doc.live = false;
        doc.cached = false;
      } else {
        let next;
        if (change.data !== undefined) next = deep_freeze(change.data);
        else next = merge_patch(before ?? EMPTY, change.patch);
        if (before === undefined) {
          doc.acknowledged = true;
        } else if (doc.acknowledged) {
          doc.doc_old = before; doc.old_version = doc.version;
        }
        doc.doc_db = next;
        doc.gone = false;
        doc.cached = change.cached === true;
        if (doc.error && doc.error.from !== 'action') doc.error = null;
      }
      if (has_members) doc.apply_members(change.members, { surprise: surprise && !first, was_acknowledged });
      // A collection change without members keeps the list: while acknowledged, that list is the accepted one.
      else if (was_acknowledged && doc.members !== undefined) doc.old_members = doc.members;
      if (change.append !== undefined) doc.stream = stream_after(doc.stream, change.append, change.rewind);
      else if (change.stream === null && doc.stream !== null) doc.stream = null;
      if (surprise && !first) this.surprise(doc, key);
      if (change.version) doc.version = Object.freeze({ ver_base: change.version.ver_base, ver_g: change.version.ver_g });
      if (typeof doc.apply_members === 'function') doc.update_range_metadata?.();
      // A job whose answer has arrived is checked with each version applied.
      const answered = book_of(doc)?.answered;
      if (answered?.size) for (const settle of [...answered.values()]) settle();
    });
    if (this.trace) {
      this.trace.changed(doc);
      if (doc_has_data(doc)) this.trace.data(doc);
    }
    this.time_wait(doc);
  }

  /** Check again the answered jobs of `doc`: the link calls it when a resume confirms a doc without a `tx`. */
  recheck(doc) {
    const answered = book_of(doc)?.answered;
    if (answered?.size) transaction(() => { for (const settle of [...answered.values()]) settle(); });
  }

  // A surprise: the doc is no longer acknowledged, and its version is kept so
  // an answer naming that version can acknowledge it again.
  surprise(doc, key) {
    doc.acknowledged = false;
    if (key === null) return;
    book_of(doc).surprises.add(key);
    let docs = this.surprised.get(key);
    if (docs === undefined) this.surprised.set(key, docs = new Set());
    docs.add(doc);
  }

  // An action's answer named `versions`: a later change at one of them is
  // expected, and a doc left unacknowledged only by changes at them is
  // acknowledged again, since the router publishes before it answers.
  answer_versions(versions) {
    for (const version of versions) {
      const key = version_key(version);
      if (key === null) continue;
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
   * Write facts about `doc` the source, the link or a request learned:
   * `cached`, `handover`, `live`, `subscribed`, `reading`, `deriving`, `error`, `lock`, `not_live`,
   * `flux`, `viewers`, `jobs`, `held`, `tentative`. Plain data is deep-frozen. The one place that
   * times the delay.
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
  time_wait(doc) {
    const book = book_of(doc);
    // A handover ends with the `cached` it explains, however the doc was confirmed or replaced.
    if (doc.handover && !doc.cached) transaction(() => { doc.handover = false; });
    if (waits(doc)) {
      if (book.timer !== null || doc.waited) return;
      book.timer = setTimeout(() => {
        book.timer = null;
        if (waits(doc)) transaction(() => { doc.waited = true; });
      }, UPDATING_AFTER_MS);
      return;
    }
    if (book.timer !== null) { clearTimeout(book.timer); book.timer = null; }
    if (doc.waited) transaction(() => { doc.waited = false; });
  }

  /** Lock the whole page while it travels (`why`), or unlock it (`null`). */
  page_lock(why) {
    transaction(() => { this.page.lock = why ? Object.freeze({ why }) : null; });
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
   */
  act(doc, name, params, { kind, label = name, deadline = ACTION_DEADLINE_MS, staged, via, queue = false } = {}) {
    const source = this.source;
    if (typeof (via ?? source?.method) !== 'function') {
      return Promise.reject(new Error(`${doc.id}: the source has no method path for action ${name}`));
    }
    params = deep_freeze({ ...params });
    if (params.dry_run === true) return this.dry_run(doc, name, params, deadline, via);
    const book = book_of(doc);
    const id = String(++this.job_ids);
    const job = { kind: kind ?? (name === 'delete' ? 'delete' : 'update'), label, deadline: null };
    write_job(doc, id, job);
    return new Promise((resolve, reject) => {
      const send = () => new Promise((done) => {
        this.send(doc, id, job, name, params, { deadline, staged, via }, (error, ok, result) => {
          if (ok) resolve(result); else reject(error);
          done();
        });
      });
      if (queue) book.queue = book.queue.then(send);
      else send();
    });
  }

  // Send one queued job and settle it: `finish(error, ok, result)` once.
  send(doc, id, job, name, params, { deadline, staged, via }, finish) {
    const book = book_of(doc);
    const seconds = Math.round(deadline / 1000);
    let answered = false;
    let settled = false;
    let result;
    let timer;
    const settle = (error, ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      book.answered.delete(id);
      transaction(() => {
        write_job(doc, id, undefined);
        if (error) doc.error = error;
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
    }, deadline);
    // A staged change carries the accepted version, so the source refuses it over an unseen one.
    const version = world.withoutRecording(() => (staged !== undefined && !doc.acknowledged ? doc.old_version : doc.version));
    call(() => (via ? via(doc, name, params, { version }) : this.source.method(doc, name, params, { version }))).then((answer) => {
      if (settled) return;
      answered = true;
      // A late answer's change gets a wait of its own before it reports as unseen.
      if (late) timer = setTimeout(unseen, deadline);
      result = answer?.result;
      const versions = answer?.versions;
      if (Array.isArray(versions)) this.answer_versions(versions);
      if (Array.isArray(versions) && versions.length === 0) return settle(null, true);
      // A source that settles on the answer's versions (the link) says when the
      // doc shows the action's effect: true, false until then, or undefined for
      // a doc it does not feed, which keeps the interim rule. An answer that
      // came by `via` is outside the doc's connection, and the source is told.
      const shows = typeof this.source.settled === 'function'
        ? () => this.source.settled(doc, Array.isArray(versions) ? versions : [], { outside: via !== undefined }) : () => undefined;
      const verdict = shows();
      if (verdict === true) return settle(null, true);
      if (verdict === false) { book.answered.set(id, () => { if (shows()) settle(null, true); }); return; }
      book.answered.set(id, () => settle(null, true));
      this.read_again(doc);
    }, (thrown) => settle(action_error(thrown), false));
  }

  // A dry run changes nothing: no job, no queue, and its body is its caller's.
  dry_run(doc, name, params, deadline, via) {
    const abort = new AbortController();
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(gad_error('transient', `no answer in ${Math.round(deadline / 1000)} s`, 'action'));
      }, deadline);
    });
    const version = world.withoutRecording(() => doc.version);
    const options = { version, signal: abort.signal };
    const answer = call(() => (via ? via(doc, name, params, options) : this.source.method(doc, name, params, options)));
    return Promise.race([answer, late]).then(
      (reply) => reply?.result,
      (thrown) => { throw thrown?.from === 'action' ? thrown : action_error(thrown); },
    ).finally(() => clearTimeout(timer));
  }

  // Ask for the doc's next version: a request-fed kind through its own
  // request, as the latest read; otherwise the source's `read`, when it has one.
  read_again(doc) {
    const reader = request_kinds.get(doc.constructor.kind);
    if (reader !== undefined) reader.read(doc, { mode: 'latest' });
    else this.source.read?.(doc);
  }

  /**
   * What the store holds, as the yardstick: docs by kind with their states,
   * how many are observed and how many stale; hits per doc (lookups through
   * `doc()`); reads and failures per computed value; starts, runs, failures
   * and teardowns per prepared value; release checks still queued. Holding
   * more docs than `ceiling`, it carries `warning`: the count, the ceiling and
   * the kinds with the most docs.
   */
  stats() {
    const kinds = {};
    let observed = 0;
    let idle = 0;
    for (const doc of this.docs.values()) {
      const { kind, state, stale } = world.withoutRecording(() => ({ kind: doc.kind, state: doc.state, stale: doc.stale }));
      const entry = kinds[kind] ??= { docs: 0, observed: 0, idle: 0, stale: 0, states: {} };
      entry.docs++;
      entry.states[state] = (entry.states[state] ?? 0) + 1;
      if (stale) entry.stale++;
      if (world.hasObservers(doc, 'doc_db')) { entry.observed++; observed++; }
      if (this.idle.has(doc)) { entry.idle++; idle++; }
    }
    const hits = Object.fromEntries([...this.hits].sort((a, b) => b[1] - a[1]));
    const computed = {};
    for (const [name, counts] of computed_counts) {
      if (this.kinds.get(name.slice(0, name.indexOf('.'))) !== undefined) computed[name] = { ...counts };
    }
    const prepared = {};
    for (const [name, counts] of prepared_counts) {
      if (this.kinds.get(name.slice(0, name.indexOf('.'))) !== undefined) prepared[name] = { ...counts };
    }
    const out = { docs: this.docs.size, ceiling: this.ceiling, locals: this.locals, observed, idle, max_idle: this.max_idle, kinds, hits, computed, prepared, pending_checks: this.pending_checks };
    if (out.docs > this.ceiling) {
      out.warning = ceiling_warning(out.docs, this.ceiling, Object.fromEntries(Object.entries(kinds).map(([kind, entry]) => [kind, entry.docs])));
    }
    return out;
  }
}

const doc_has_data = (doc) => world.withoutRecording(() => doc.doc_db !== undefined || doc.members !== undefined);

// The ceiling warning: the count, the ceiling and the three kinds with the most docs.
function ceiling_warning(docs, ceiling, counts) {
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 3);
  return `${docs} docs, past the ceiling of ${ceiling}: ${top.map(([kind, n]) => `${kind} ${n}`).join(', ')}`;
}

const FACTS = new Set(['cached', 'handover', 'live', 'subscribed', 'reading', 'deriving', 'error', 'lock', 'not_live', 'unreachable', 'flux', 'viewers', 'jobs', 'held', 'tentative']);

// Call `fn`, turning a synchronous throw into a rejection.
function call(fn) {
  try { return Promise.resolve(fn()); } catch (thrown) { return Promise.reject(thrown); }
}

// An action's failure as the doc's action error: its own class when it names one, else internal.
function action_error(thrown) {
  if (thrown !== null && typeof thrown === 'object' && ERROR_CLASSES.includes(thrown.class)) {
    return gad_error(thrown.class, thrown.why ?? thrown.message ?? thrown.class, 'action');
  }
  return gad_error('internal', thrown instanceof Error ? thrown.message : String(thrown), 'action');
}

// Add, replace or (with `undefined`) remove job `id` in `doc.jobs`.
function write_job(doc, id, job) {
  transaction(() => {
    const jobs = { ...world.withoutRecording(() => doc.jobs) };
    if (job === undefined) delete jobs[id];
    else jobs[id] = Object.freeze(job);
    doc.jobs = Object.freeze(jobs);
  });
}

const has_delete_job = (doc) => Object.values(doc.jobs).some((job) => job.kind === 'delete');

/**
 * Whether an action may run on `docs` now: `''`, or the first reason it may
 * not. It reads the facts, never the shown state: the page's travel lock, no
 * data, `cached`, not `live`, an owner the hub cannot reach, the source's `not_live`, a source error, the doc's lock (its own, its
 * kind's, `denied`), a delete job on it or on an ancestor reached through a
 * relation declared `ancestor`, and a `held` row. A reconnect alone, a source
 * re-deriving, an update job and an action's own error stop nothing.
 */
export function can_act(...docs) {
  for (const doc of docs) {
    const reason = act_reason(doc);
    if (reason) return reason;
  }
  return '';
}

function act_reason(doc) {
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
  if (error && error.from !== 'action' && error.class !== 'denied') return `it could not be read: ${error.why}`;
  const lock = doc.lock_reason;
  if (lock) return lock;
  if (has_delete_job(doc)) return 'it is being deleted';
  const ancestor = ancestor_lock(doc, new Set([doc]));
  if (ancestor) return ancestor;
  if (doc.held) return doc.held.why || 'it changed under the pointer';
  return '';
}

// A delete job on an ancestor, followed through relations declared `ancestor`.
function ancestor_lock(doc, seen) {
  for (const [field, spec] of Object.entries(relations_of(doc.constructor))) {
    if (!spec.ancestor) continue;
    const found = doc[field];
    if (found === undefined || found === null) continue;
    for (const up of spec.many ? found : [found]) {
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
 */
export function relations_of(Kind) {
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

// One name is one value: computed, prepared and relation names may not meet,
// nor shadow what Doc itself defines or take a name the engine keeps.
function check_names(Kind) {
  const seen = new Map();
  for (const group of ['computed', 'prepared', 'relations']) {
    if (!Object.hasOwn(Kind, group)) continue;
    for (const name of Object.keys(Kind[group])) {
      if (seen.has(name)) throw new TypeError(`${Kind.kind}.${name} is both ${seen.get(name)} and ${group}`);
      if (ENGINE_NAMES.has(name)) throw new TypeError(`${Kind.kind}.${name} is a name the engine keeps for its own bookkeeping`);
      if (name !== 'data' && name in Doc.prototype) throw new TypeError(`${Kind.kind}.${name} shadows Doc's own ${name}`);
      for (const base of base_prototypes) {
        if (base.isPrototypeOf(Kind.prototype) && Object.hasOwn(base, name)) {
          throw new TypeError(`${Kind.kind}.${name} shadows ${base.constructor.name}'s own ${name}`);
        }
      }
      seen.set(name, group);
    }
  }
}

// A static prepared entry is a getter that asks for the prepared value.
function install_prepared(Kind) {
  for (const [name, fn] of Object.entries(Kind.prepared)) {
    if (typeof fn !== 'function') throw new TypeError(`${Kind.kind}.${name} is not a function`);
    Object.defineProperty(Kind.prototype, name, {
      configurable: true,
      get() { return this.prepared(name, fn); },
    });
  }
}

// A relation is a lazy computed over the keys in `data[field]`: the referent
// doc, or a frozen array of them, `undefined` while data or any referent is
// missing and `null` when the field holds no key. Every referent is read
// before it decides.
function install_relations(Kind) {
  for (const [field, spec] of Object.entries(Kind.relations)) {
    if (typeof spec?.kind !== 'string') throw new TypeError(`${Kind.kind}.${field} names no kind`);
    Object.defineProperty(Kind.prototype, field, {
      configurable: true,
      get() {
        try {
          const data = this.data;
          if (data === undefined) return undefined;
          const keys = data[field];
          if (keys === undefined || keys === null) return null;
          const read = () => {
            if (spec.many) return this.store.gather(spec.kind, keys);
            const doc = this.store.doc(spec.kind, keys);
            return doc.data === undefined ? undefined : doc;
          };
          const reader = traced && this.store.trace ? frame() : null;
          return reader ? within({ ...reader, path: [...reader.path, label_of(this, field)] }, read) : read();
        } catch (thrown) {
          throw with_provenance(thrown, label_of(this, field));
        }
      },
    });
  }
}

// A computed value is a getter that records what it reads and caches nothing:
// lazy, run on each read, its readers told on any change of an input (no
// cutoff; that is a prepared value's, stage 3). A throw is rethrown with
// `kind#key.name` appended to its provenance, so a chain reads as a path.
function install_computed(Kind) {
  for (const [name, fn] of Object.entries(Kind.computed)) {
    if (typeof fn !== 'function') throw new TypeError(`${Kind.kind}.${name} is not a function`);
    const counts = { reads: 0, errors: 0 };
    computed_counts.set(`${Kind.kind}.${name}`, counts);
    Object.defineProperty(Kind.prototype, name, {
      configurable: true,
      get() {
        counts.reads++;
        try {
          return fn.call(this);
        } catch (thrown) {
          counts.errors++;
          throw with_provenance(thrown, label_of(this, name));
        }
      },
    });
  }
}
