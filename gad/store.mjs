// The store: makes each doc (doc.mjs) once, subscribes it through its source while
// it is observed and applies what the source sends.
//
// @tt-about gad-doc
import { world, deep_freeze, freeze_data } from './engine.mjs';
import { Trace } from './trace.mjs';
import { DOC_FIELDS, MAX_TIMER_MS, UPDATING_AFTER_MS, merge_patch } from './wire.mjs';
import {
  EMPTY, Doc, gad_of, book_of, in_use, computed_counts, prepared_counts, doc_id,
  has_no_source, waits, report_change, source_error,
} from './doc.mjs';
import { inspecting, inspect, require_held_doc } from './inspect.mjs';
import { install_kind } from './kinds.mjs';
import { run_action } from './actions.mjs';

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
// `answered` holds, per job, what settles it on the next applied version (both: actions.mjs).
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
 *   members?: Ref[], append?: Append, rewind?: number, stream?: null, answer_version?: Version}} Change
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
    /** Release and teardown checks still queued in this store. */
    this.pending_checks = 0;
    /** The link's state, `connecting`, `up` or `down`, which every doc's state reads. */
    this.net = observable({ link: /** @type {'connecting'|'up'|'down'} */ ('connecting') });
    /** The page: `lock` `{why}` while it travels, which every `can_act` reads. */
    this.page = observable({ lock: /** @type {Readonly<{why: string}>|null} */ (null) });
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
      // A doc's id is `kind#key`, split at its first `#`: a key may hold one, a kind may not.
      if (Kind.kind.includes('#')) throw new TypeError(`${Kind.name}.kind holds a #`);
      const known = this.kinds.get(Kind.kind);
      if (known && known !== Kind) throw new Error(`kind ${Kind.kind} is already registered`);
      install_kind(Kind);
      this.kinds.set(Kind.kind, Kind);
    }
    return this;
  }

  /**
   * The doc of `kind` (a name or a registered class) and `key`, made once.
   * Reading subscribes the doc. After the flush the store checks for observers
   * and keeps an unused subscription until idle eviction.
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
   * A formatter row stops at a missing doc. Other `inspect` reads may make one without storing it.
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
      require_held_doc();
      doc = observable(new Kind(key));
      Object.assign(gad_of(doc), new_book(this, false));
      if (!inspecting) {
        this.docs.set(id, doc);
        this.check_ceiling();
      }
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
    if (this.idle.has(doc)) this.#cancel_idle(doc);
    else this.#subscribe(doc);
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
      try {
        this.source?.unsub(doc, options);
      } finally {
        // A second dispose does nothing, so a failed `unsub` still ends the hold.
        if (!book.views && !book.held) this.released(doc);
      }
    };
  }

  // The release check: the engine's hook fires while a sole reader reruns too, so
  // the check waits for the next macrotask, after the shared draw flush.
  /** @param {Doc} doc */
  check_release(doc) {
    if (has_no_source(doc)) return;
    this.queue_check(book_of(doc), () => this.release(doc));
  }

  /**
   * Internal to Gad's modules. Run `check` in the next macrotask, unless one is already queued for `target`.
   * @param {{checking: boolean}} target
   * @param {() => void} check
   */
  queue_check(target, check) {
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
    if (world.hasObservers(doc, 'doc_db') || !book.held) { this.#cancel_idle(doc); return false; }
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
    if (this.idle_timer !== null || this.idle.size === 0 || !Number.isFinite(this.idle_ms)) return;
    const [used] = this.idle.values();
    this.idle_timer = setTimeout(() => {
      this.idle_timer = null;
      try {
        for (const [doc, last_used] of this.idle) {
          if (Date.now() - last_used < this.idle_ms) break;
          this.evict(doc);
        }
      } finally {
        // After a failed eviction the docs still unused keep their timer.
        this.#time_idle();
      }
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
    try {
      this.source?.unsub(doc);
    } finally {
      // With `held` gone nothing evicts the doc again, so a failed `unsub` still ends the hold.
      if (!book.views) this.released(doc);
    }
  }

  /**
   * Internal to Gad's modules. Write the facts of `doc` once no hold asks for it and nothing
   * feeds it: its data stays, unconfirmed. Its trace entry ends here too. The link calls it
   * when the last subscription of such a doc ends after the hold did.
   * @param {Doc} doc
   */
  released(doc) {
    this.trace?.released(doc);
    transaction(() => {
      // Remember through an announced hub restart that the data was confirmed until it
      // ([[gad-doc]] § The one delay).
      doc.handover = Boolean(this.source?.handover && (doc.live || doc.handover));
      doc.subscribed = false;
      doc.live = false;
      doc.deriving = false; // nothing says when it ends; a resume of a doc still deriving says so again
      if (doc.doc_db !== undefined) doc.cached = true;
      report_change(doc);
    });
    this.time_wait(doc);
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
      if (data !== undefined) { doc.doc_db = freeze_data(data); doc.acknowledged = true; }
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
    if (Kind === undefined || this.kinds.get(Kind.kind) !== Kind) throw new Error(`kind ${Kind?.kind ?? kind} is not registered`);
    return Kind;
  }

  /**
   * Apply what the source sent for `doc`, in one transaction:
   * `{data}` replaces it, `{patch}` applies an RFC 7396 merge patch,
   * `{gone: true}` says the source no longer has it; with `version`
   * `{ver_base, ver_g}`, `by` the agent that made the change, and `cached` when
   * it comes from the local cache. On a collection, `members` (`[{kind, key}]`,
   * in order) replaces its membership, with or without a body. `append`
   * (`{stream, at, end, items, more?}`) adds its items to the doc's stream when
   * it continues what the doc holds, and makes them the stream otherwise; the
   * link decides which appends reach here (wire rule 19), and gives `rewind`, a
   * number of items, when the append answers a resume sent from that many.
   * `stream: null` says the doc has no stream. `append.earlier` says items were
   * appended before `version`, so no answered version makes them expected.
   * `answer_version` names the version whose answer covers a change that leaves
   * the doc's version as it is.
   * For how a change moves `doc_old` and `acknowledged`, see [[gad-doc]] § Three
   * versions; for `old_members` and what counts as a surprise, see [[collection]]
   * § Acknowledgement of the list and § Expected or a surprise.
   * @param {Doc} doc
   * @param {Change} change
   */
  apply(doc, change) {
    const has_members = change.members !== undefined;
    if (has_members && !doc.takes_members) {
      throw new TypeError(`${doc.id}: members apply only to a collection`);
    }
    const has_stream = change.append !== undefined || change.stream === null;
    if (change.data === undefined && change.patch === undefined && !change.gone && !has_members && !change.version && !has_stream) {
      throw new TypeError(`${doc.id}: a change needs data, patch, gone, members, a stream or a version`);
    }

    // The version whose answer covers this change: none when it brings items appended before it.
    const covered = change.answer_version ?? change.version;
    const key = covered === undefined || change.append?.earlier ? null : version_key(covered);
    const surprise = change.by !== undefined && change.by !== this.agent && !(key !== null && this.answered.has(key));
    transaction(() => {
      const was_acknowledged = doc.acknowledged;
      const is_first_version = this.#apply_body(doc, change);

      doc.apply_members(change.members, { surprise: surprise && !is_first_version, was_acknowledged });
      if (change.append !== undefined) doc.stream = stream_after(doc.stream, change.append, change.rewind);
      else if (change.stream === null && doc.stream !== null) doc.stream = null;
      if (surprise && !is_first_version) this.surprise(doc, key);
      if (change.version) doc.version = Object.freeze({ ver_base: change.version.ver_base, ver_g: change.version.ver_g });
      doc.update_range_metadata();
      // A job whose answer has arrived is checked with each version applied.
      this.recheck(doc);
      // Inside the transaction: the reruns it wakes at its close look up this change's number.
      this.trace?.changed(doc);
    });
    if (doc_has_data(doc)) this.trace?.data_arrived(doc);
    this.time_wait(doc);
  }

  // The body step of `apply`, inside its transaction and before `doc.version` is written.
  // Returns whether the change counts as the first version, which is never a surprise.
  /**
   * @param {Doc} doc
   * @param {Change} change
   * @returns {boolean}
   */
  #apply_body(doc, change) {
    if (!change.gone && (change.data !== undefined || change.patch !== undefined)) return this.#apply_data_or_patch(doc, change);
    const is_first_version = !doc.has_data();
    const before = doc.doc_db;
    // A gone doc keeps its content in `doc_old` whatever the acknowledgement. Membership, stream or
    // version alone keeps the data, but a version is still replaced, so an acknowledged doc's `doc_old`
    // moves to what was shown.
    if (before !== undefined && (change.gone || doc.acknowledged)) set_doc_old(doc, before);
    if (change.gone) {
      doc.doc_db = undefined;
      doc.gone = true;
      doc.live = false;
      doc.cached = false;
    }
    return is_first_version;
  }

  // `{data}` or `{patch}`: the new version and what it does to the acknowledgement.
  /**
   * @param {Doc} doc
   * @param {Change} change
   * @returns {boolean}
   */
  #apply_data_or_patch(doc, change) {
    const before = doc.doc_db;
    // The doc was deleted and the tab has not acknowledged that, so `doc_old` still holds the
    // version it accepted. Data that arrives now is a change to a doc the tab has seen, not a
    // first version ([[gad-doc]] § Three versions, Restore before acknowledgement).
    const restores_unaccepted = before === undefined && doc.gone && !doc.acknowledged && doc.doc_old !== undefined;
    // The first version arrives acknowledged, whoever made it.
    const is_first_version = !doc.has_data() && !restores_unaccepted;
    const next = freeze_data(change.data !== undefined ? change.data : merge_patch({ target: before ?? EMPTY, patch: change.patch }));

    if (before === undefined) {
      // An answer that names the deletion's version must not acknowledge the restored data.
      this.forget_surprises(doc);
      doc.acknowledged = true;
    } else if (doc.acknowledged) set_doc_old(doc, before);

    doc.doc_db = next;
    doc.gone = false;
    doc.cached = change.cached === true;
    if (source_error(doc)) doc.error = null;
    return is_first_version;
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
   * Plain data is deep-frozen.
   * @param {Doc} doc
   * @param {Facts} facts
   */
  set_facts(doc, facts) {
    transaction(() => {
      for (const [name, value] of Object.entries(facts)) {
        if (!FACTS.has(name)) throw new TypeError(`${name} is not a fact set_facts writes`);
        doc[name] = freeze_data(value);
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
   * `Doc.action`'s way in, once `can_act` allowed it: `run_action` (actions.mjs) says how the job runs.
   * @param {Doc} doc
   * @param {string} name
   * @param {ActionOptions & {params: Record<string, unknown>}} action
   * @returns {Promise<unknown>}
   */
  act(doc, name, action) {
    return run_action(this, doc, name, action);
  }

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

// The data being replaced goes to `doc_old`: called before `doc.version` is written.
/** @type {(doc: Doc, before: unknown) => void} */
const set_doc_old = (doc, before) => { doc.doc_old = before; doc.old_version = doc.version; };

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
