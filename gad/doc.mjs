// The doc: one cascade observable per (kind, key), `observable(new Kind(key))`,
// holding Gad's three versions of its data and the facts its state is derived
// from, with the kind's computed and prepared values and its relations on the
// same object. The store makes each doc once, subscribes it while it is
// observed and releases it when nothing is. Design: gux-test's finding *A
// simplified Gad good enough for the nexus* §§ 3.1, 3.2, 3.4 and 4; concept
// docs/concepts/gad-doc.md.
//
// @tt-about gad-doc
import { world, deep_freeze, reads_of, has_sinks, detached } from './engine.mjs';

const { observable, transaction } = world;

/** How long a read or a load runs before it shows: the one delay (nexus-reading.mjs). */
export const UPDATING_AFTER_MS = 1000;

/** The doc states of finding § 4, in precedence order: the first that holds wins. */
export const STATES = Object.freeze(['missing', 'deleted', 'deleting', 'unavailable', 'initiating',
  'loading', 'locked', 'flux', 'updating', 'changed', 'normal']);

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

// What Gad keeps per doc that no reader may depend on: its store, whether it is
// local, its delay timer, whether the source holds it (`held`), whether a
// release check is queued, and its prepared values. A property on the doc,
// Symbol-keyed or not, would be reactive on cascade 3.0, so it lives here.
const books = new WeakMap();
const new_book = (store, local) => ({ store, local, timer: null, held: false, checking: false, prepared: new Map() });

// Counters for stats(): plain, never observed.
const computed_counts = new Map();
const prepared_counts = new Map();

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

function with_provenance(thrown, label) {
  const error = thrown instanceof Error ? thrown : new Error(String(thrown));
  const provenance = Array.isArray(error.provenance) ? error.provenance : (error.provenance = []);
  provenance.push(label);
  return error;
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
    this.reading = false;
    this.waited = false;
    this.deriving = false;
    this.error = null;
    this.jobs = EMPTY;
    this.flux = EMPTY;
    this.viewers = EMPTY;
    this.lock = null;
    this.not_live = null;
    this.gone = false;
  }

  /** Whether this kind's `data` is itself computed: a derived doc, with no source. */
  static get derived() {
    for (let k = this; k && k !== Doc; k = Object.getPrototypeOf(k)) {
      if (Object.hasOwn(k, 'computed') && Object.hasOwn(k.computed, 'data')) return true;
    }
    return false;
  }

  get kind() { return this.constructor.kind; }
  get store() { return books.get(this)?.store; }
  /** `kind#key`, as provenance and repeater names write it. */
  get id() { return `${this.kind}#${this.key}`; }

  /** The latest version the source sent, deep-frozen: what is shown as data. */
  get data() { return this.doc_db; }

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

  /** Held data that is not live or is in error: a flag beside the state. */
  get stale() {
    if (has_no_source(this)) return false;
    if (this.doc_db === undefined) return false;
    const error = this.error;
    return !this.live || (error !== null && error.from !== 'action');
  }

  /** The doc's state, derived from its facts: the first row of § 4 that holds. */
  get state() { return derive_state(this, false); }

  /**
   * The state to show: `state`, except that a read (`reading`) and a load
   * show only once they have run `UPDATING_AFTER_MS`. Jobs, `cached` and a
   * source's `deriving` show at once. Gating reads the facts, never this.
   */
  get shown_state() { return derive_state(this, !this.waited); }

  /** Accept the latest version: `changed` ends, and later versions move `doc_old` again. */
  acknowledge() {
    transaction(() => { this.acknowledged = true; });
  }

  /** Stage a local change in `doc_new`, merged over what is staged or shown; never shown as data. */
  stage(patch) {
    transaction(() => {
      const base = this.doc_new ?? this.doc_db ?? EMPTY;
      this.doc_new = Object.freeze({ ...base, ...deep_freeze(patch) });
    });
  }

  /** Drop the staged change. */
  unstage() {
    transaction(() => { this.doc_new = undefined; });
  }

  /** Ask the source to run action `name`. A derived or local doc has no source and refuses. */
  action(name, params = {}) {
    if (has_no_source(this)) {
      const which = this.constructor.derived ? 'derived' : 'local';
      return Promise.reject(new Error(`${this.id}: a ${which} doc has no source and refuses action ${name}`));
    }
    return this.store.act(this, name, params);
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
    const book = books.get(this);
    if (book === undefined) return fn.call(this);
    let entry = book.prepared.get(name);
    if (entry === undefined) {
      const doc = this;
      const label = `${this.id}.${name}`;
      const counts = prepared_counts_of(this.kind, name);
      counts.starts++;
      entry = { handle: null, checking: false, latched: false };
      book.prepared.set(name, entry);
      entry.handle = detached(label, () => {
        counts.runs++;
        let value;
        try { value = deep_freeze(fn.call(doc)); } catch (thrown) {
          counts.errors++;
          value = new Failed(with_provenance(thrown, label));
        }
        doc['$' + name] = value;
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
    const book = books.get(this);
    if (book === undefined) return undefined;
    let entry = book.prepared.get(name);
    if (entry === undefined) {
      const doc = this;
      const label = `${this.id}.${name}`;
      entry = { handle: null, checking: false, latched: false };
      book.prepared.set(name, entry);
      entry.handle = detached(label, () => {
        if (entry.latched || !doc.live || doc.cached) return;
        let value;
        try { value = fn.call(doc); } catch (thrown) {
          doc['$' + name] = new Failed(with_provenance(thrown, label));
          return;
        }
        if (value === undefined) return;
        entry.latched = true;
        doc['$' + name] = deep_freeze(value);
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
    const book = books.get(this);
    let entry = book.prepared.get(name);
    if (entry === undefined) book.prepared.set(name, entry = { handle: null, checking: false, latched: true });
    entry.latched = true;
    stop(entry);
    transaction(() => { this['$' + name] = deep_freeze(value); });
  }

  /**
   * cascade's hook, found through the proxy: the last observer of `key` has
   * gone. It also fires while a sole reader reruns, so this only queues a
   * check that runs after the draw flush.
   */
  onRemovedLastObserver(desc, key) {
    const book = books.get(this);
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

function has_no_source(doc) {
  return books.get(doc)?.local === true || doc.constructor.derived;
}

// § 4. `delay` hides a read-sense `updating` and a `loading` that have not
// waited yet: loading then shows as initiating, and the read as the row below.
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
    const link = doc.store?.net.link;
    if ((error && error.from !== 'action') || link === 'down' || doc.not_live) return 'unavailable';
    if (!doc.subscribed || link !== 'up') return 'initiating';
    return delay ? 'initiating' : 'loading';
  }
  if (doc.lock_reason) return 'locked';
  if (Object.keys(doc.flux).length) return 'flux';
  if (update_job || doc.cached || doc.deriving || (doc.reading && !delay)) return 'updating';
  if (!doc.acknowledged && doc.doc_old !== undefined && !world.sameAsPreviousDeep(doc.doc_old, doc.doc_db)) return 'changed';
  return 'normal';
}

// Whether a doc is waiting on a read or a load, which is what the delay times.
function waits(doc) {
  if (doc.reading) return true;
  return doc.doc_db === undefined && doc.subscribed && !doc.gone && !doc.error;
}

/**
 * The store: registers the kinds, makes each doc once, subscribes it through
 * the source while it is observed and applies what the source sends.
 */
export class Store {
  constructor({ agent = null, source = null } = {}) {
    /** This browser's agent: a change whose `by` differs is another agent's. */
    this.agent = agent;
    /** Where docs are subscribed: `{sub(doc), unsub(doc)}`, the link in the end. */
    this.source = source;
    /** Release and teardown checks queued and not yet run: stage 4's `settled()` waits on it. */
    this.pending_checks = 0;
    /** The link's state, `connecting`, `up` or `down`, which every doc's state reads. */
    this.net = observable({ link: 'connecting' });
    this.kinds = new Map();
    this.docs = new Map();
    this.hits = new Map();
    this.locals = 0;
  }

  /** Register kinds: each `static computed` entry becomes a recording getter on the kind. */
  register(...kinds) {
    for (const Kind of kinds) {
      if (!(Kind.prototype instanceof Doc)) throw new TypeError(`${Kind.name} does not extend Doc`);
      if (!Object.hasOwn(Kind, 'kind')) throw new TypeError(`${Kind.name} has no static kind`);
      const known = this.kinds.get(Kind.kind);
      if (known && known !== Kind) throw new Error(`kind ${Kind.kind} is already registered`);
      this.kinds.set(Kind.kind, Kind);
      check_names(Kind);
      if (Object.hasOwn(Kind, 'computed')) install_computed(Kind);
      if (Object.hasOwn(Kind, 'prepared')) install_prepared(Kind);
      if (Object.hasOwn(Kind, 'relations')) install_relations(Kind);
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
    const id = `${Kind.kind}#${key}`;
    this.hits.set(id, (this.hits.get(id) ?? 0) + 1);
    let doc = this.docs.get(id);
    if (doc === undefined) {
      doc = observable(new Kind(key));
      books.set(doc, new_book(this, false));
      this.docs.set(id, doc);
    }
    this.watched(doc);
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

  /** First access: subscribe a doc the source does not hold yet, then check it after the flush. */
  watched(doc) {
    const book = books.get(doc);
    if (book.local || book.held || doc.constructor.derived) return;
    book.held = true;
    this.source?.sub(doc);
    this.check_release(doc);
  }

  // The release check: cascade's hook fires while a sole reader reruns too, so
  // the check waits for the next macrotask, after the shared draw flush.
  check_release(doc) {
    const book = books.get(doc);
    if (book.checking || book.local) return;
    book.checking = true;
    this.pending_checks++;
    setTimeout(() => {
      book.checking = false;
      this.pending_checks--;
      this.release(doc);
    }, 0);
  }

  /**
   * Unwatched: release `doc` when nothing observes its `doc_db`. It keeps its
   * data with `cached` set, so a returning reader paints at once and shows
   * `updating` until the source confirms it. A doc observed again is
   * subscribed again.
   */
  release(doc) {
    const book = books.get(doc);
    if (book.local || doc.constructor.derived) return;
    if (has_sinks(doc, 'doc_db')) {
      if (!book.held) { book.held = true; this.source?.sub(doc); }
      return;
    }
    if (!book.held) return;
    book.held = false;
    this.source?.unsub(doc);
    transaction(() => {
      doc.subscribed = false;
      doc.live = false;
      if (doc.doc_db !== undefined) doc.cached = true;
    });
    this.time_wait(doc);
  }

  // The teardown check of a prepared value, after the flush as the release check.
  check_prepared(doc, name) {
    const entry = books.get(doc).prepared.get(name);
    if (entry === undefined || entry.checking || entry.latched) return;
    entry.checking = true;
    this.pending_checks++;
    setTimeout(() => {
      entry.checking = false;
      this.pending_checks--;
      if (entry.latched || has_sinks(doc, '$' + name)) return;
      stop(entry);
      books.get(doc).prepared.delete(name);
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
    books.set(doc, new_book(this, true));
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
   * cache. The acknowledgement rules: `doc_old` moves to the replaced version
   * only while the doc is acknowledged; a change by another agent clears
   * `acknowledged`; the first version arrives acknowledged; a gone doc keeps
   * its content in `doc_old`.
   */
  apply(doc, change) {
    transaction(() => {
      const before = doc.doc_db;
      if (change.gone) {
        if (before !== undefined) { doc.doc_old = before; doc.old_version = doc.version; }
        doc.doc_db = undefined;
        doc.gone = true;
        doc.live = false;
        doc.cached = false;
      } else {
        let next;
        if (change.data !== undefined) next = deep_freeze(change.data);
        else if (change.patch !== undefined) next = Object.freeze({ ...(before ?? EMPTY), ...deep_freeze(change.patch) });
        else throw new TypeError(`${doc.id}: a change needs data, patch or gone`);
        if (before === undefined) {
          doc.acknowledged = true;
        } else {
          if (doc.acknowledged) { doc.doc_old = before; doc.old_version = doc.version; }
          if (change.by !== undefined && change.by !== this.agent) doc.acknowledged = false;
        }
        doc.doc_db = next;
        doc.gone = false;
        doc.cached = change.cached === true;
        if (doc.error && doc.error.from !== 'action') doc.error = null;
      }
      if (change.version) doc.version = Object.freeze({ ver_base: change.version.ver_base, ver_g: change.version.ver_g });
    });
    this.time_wait(doc);
  }

  /**
   * Write facts about `doc` the source, the link or a request learned:
   * `live`, `subscribed`, `reading`, `deriving`, `error`, `lock`, `not_live`,
   * `flux`, `viewers`, `jobs`. Plain data is deep-frozen. The one place that
   * times the delay.
   */
  set_facts(doc, facts) {
    transaction(() => {
      for (const [name, value] of Object.entries(facts)) {
        if (!FACTS.has(name)) throw new TypeError(`${name} is not a fact set_facts writes`);
        doc[name] = deep_freeze(value);
      }
    });
    this.time_wait(doc);
  }

  // The one delay: once a doc waits on a read or a load, `waited` turns true
  // after UPDATING_AFTER_MS if it still waits; it turns false when it stops.
  time_wait(doc) {
    const book = books.get(doc);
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

  /** Send an action to the source. Stage 6 (local actions) supplies it. */
  act(doc, name) {
    return Promise.reject(new Error(`${doc.id}: no action path yet for ${name}`));
  }

  /**
   * What the store holds, as the yardstick: docs by kind with their states,
   * how many are observed and how many stale; hits per doc (lookups through
   * `doc()`); reads and failures per computed value; starts, runs, failures
   * and teardowns per prepared value; release checks still queued.
   */
  stats() {
    const kinds = {};
    let observed = 0;
    for (const doc of this.docs.values()) {
      const { kind, state, stale } = world.withoutRecording(() => ({ kind: doc.kind, state: doc.state, stale: doc.stale }));
      const entry = kinds[kind] ??= { docs: 0, observed: 0, stale: 0, states: {} };
      entry.docs++;
      entry.states[state] = (entry.states[state] ?? 0) + 1;
      if (stale) entry.stale++;
      if (has_sinks(doc, 'doc_db')) { entry.observed++; observed++; }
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
    return { docs: this.docs.size, locals: this.locals, observed, kinds, hits, computed, prepared, pending_checks: this.pending_checks };
  }
}

const FACTS = new Set(['live', 'subscribed', 'reading', 'deriving', 'error', 'lock', 'not_live', 'flux', 'viewers', 'jobs']);

/**
 * A kind's relations as the hub reads them: `{field: {kind, many, push}}`,
 * `push` true unless declared false, frozen.
 */
export function relations_of(Kind) {
  const out = {};
  for (let k = Kind; k && k !== Doc; k = Object.getPrototypeOf(k)) {
    if (!Object.hasOwn(k, 'relations')) continue;
    for (const [field, spec] of Object.entries(k.relations)) {
      out[field] ??= Object.freeze({ kind: spec.kind, many: spec.many === true, push: spec.push !== false });
    }
  }
  return Object.freeze(out);
}

// One name is one value: computed, prepared and relation names may not meet,
// nor shadow what Doc itself defines.
function check_names(Kind) {
  const seen = new Map();
  for (const group of ['computed', 'prepared', 'relations']) {
    if (!Object.hasOwn(Kind, group)) continue;
    for (const name of Object.keys(Kind[group])) {
      if (seen.has(name)) throw new TypeError(`${Kind.kind}.${name} is both ${seen.get(name)} and ${group}`);
      if (name !== 'data' && name in Doc.prototype) throw new TypeError(`${Kind.kind}.${name} shadows Doc's own ${name}`);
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
          if (spec.many) return this.store.gather(spec.kind, keys);
          const doc = this.store.doc(spec.kind, keys);
          return doc.data === undefined ? undefined : doc;
        } catch (thrown) {
          throw with_provenance(thrown, `${this.kind}#${this.key}.${field}`);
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
          throw with_provenance(thrown, `${this.kind}#${this.key}.${name}`);
        }
      },
    });
  }
}
