// The store: makes each doc (doc.mjs) once, subscribes it through its source while
// it is observed, applies what the source sends and runs the docs' actions.
//
// @tt-about gad-doc
import { world, deep_freeze } from './engine.mjs';
import { Trace } from './trace.mjs';
import { DOC_FIELDS, UPDATING_AFTER_MS, merge_patch } from './wire.mjs';
import { ACTION_DEADLINE_MS, ERROR_CLASSES, gad_error, EMPTY, MAX_TIMER_MS, gad_of, book_of, in_use, prepared_key, computed_counts, prepared_counts, doc_id, Doc, stop, count_teardown, inspecting, inspect, has_no_source, waits, report_change, install_kind } from './doc.mjs';

const { observable, transaction } = world;

/** @typedef {import('./doc.mjs').DocError} DocError */
/** @typedef {import('./doc.mjs').Version} Version */
/** @typedef {import('./doc.mjs').Job} Job */
/** @typedef {import('./doc.mjs').Append} Append */
/** @typedef {import('./doc.mjs').Stream} Stream */
/** @typedef {import('./doc.mjs').DocState} DocState */
/** @typedef {import('./doc.mjs').Ref} Ref */
/** @typedef {import('./doc.mjs').Method} Method */
/** @typedef {import('./doc.mjs').ActionOptions} ActionOptions */
/** @typedef {import('./doc.mjs').PreparedEntry} PreparedEntry */
/** @typedef {import('./doc.mjs').Book} Book */
/** @typedef {import('./doc.mjs').ErrorClass} ErrorClass */
/** @typedef {import('./doc.mjs').ComputedCounts} ComputedCounts */
/** @typedef {import('./doc.mjs').PreparedCounts} PreparedCounts */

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

// `queue` chains the doc's queued actions (`save()`, `{queue: true}`), each sent once the
// queued one before it settled; an action without `queue` is sent at once;
// `answered` holds, per job, what settles it on the next applied version.
// `surprises` holds the version keys of the surprises since the doc was last acknowledged, and
// `UNVERSIONED` when one had no version.
/** @type {(store: Store, local: boolean) => Book} */
const new_book = (store, local) => ({ store, local, timer: null, held: false, checking: false, prepared: new Map(),
  queue: Promise.resolve(), answered: new Map(), surprises: new Set() });

/** How many answered action versions a store remembers, to tell an own change from a surprise. */
export const ANSWERED_KEPT = 256;

// A version's key for matching: a doc's version carries no owner, and a `ver_base` names one
// run of one owner.
/** @type {(version: Version) => string} */
const version_key = (version) => `${version.ver_base}:${version.ver_g}`;

// Stands in a book's `surprises` for each surprise without a version. No version key is without a colon.
const UNVERSIONED = 'unversioned';

// Release and teardown checks queued in every store: what track's settled() waits for.
let all_checks = 0;

/** How many release and teardown checks are queued, in all stores, and not yet run. */
export const checks_pending = () => all_checks;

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

/** @typedef {{docs: number, observed: number, idle: number, stale: number, states: Partial<Record<DocState|'failed', number>>}} KindStats */

/**
 * What a source sends for a doc (`Store.apply`).
 * @typedef {{data?: unknown, patch?: unknown, gone?: boolean, version?: Version, by?: string, cached?: boolean,
 *   members?: Ref[], append?: Append, rewind?: number, stream?: null}} Change
 */

/**
 * What `set_facts` writes.
 * @typedef {{cached?: boolean, handover?: boolean, live?: boolean, subscribed?: boolean, deriving?: boolean,
 *   error?: DocError|null, lock?: {why?: string}|null, not_live?: {why?: string}|null, unreachable?: {why?: string}|null,
 *   flux?: Readonly<Record<string, {by: string, value: unknown}>>, viewers?: readonly string[],
 *   jobs?: Readonly<Record<string, Readonly<Job>>>, held?: {why?: string, of?: string}|null, tentative?: boolean}} Facts
 */

/**
 * @typedef {{sub(doc: Doc, options?: {push_members?: boolean}): void, unsub(doc: Doc, options?: {push_members?: boolean}): void,
 *   method?: Method, settled?(doc: Doc, versions: Version[], options: {outside: boolean}): boolean|undefined, read?(doc: Doc): void, handover?: boolean}} Source
 */

/**
 * @typedef {{docs: number, ceiling: number, locals: number, observed: number, idle: number, max_idle: number,
 *   kinds: Record<string, KindStats>, hits: Record<string, number>, computed: Record<string, ComputedCounts>,
 *   prepared: Record<string, PreparedCounts>, pending_checks: number, warning?: string}} Stats
 */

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
      install_kind(Kind);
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
      // Confirmed when an announced restart began: asked for again before that ends, it is handed over.
      doc.handover = Boolean(this.source?.handover && (doc.live || doc.handover));
      doc.subscribed = false;
      doc.live = false;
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
      count_teardown(doc, name);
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
