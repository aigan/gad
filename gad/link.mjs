// The link client: a tab's half of the wire protocol (protocol/wire.md) over
// one connection at a time, a Store's source. It counts the store's holds per
// doc and subscribes each doc once, applies each `tx` in one engine
// transaction, resumes what it holds on every new connection, sends again
// every request a dead connection left open (an action under its own `req`,
// so it runs once; a `sub` nobody holds any more is ended instead), and
// settles action jobs on the answer's versions. A doc's append stream is taken
// by offset: an append that continues what the doc holds is added, a repeat
// is dropped, and any other is left out and the doc resumed from the offset
// held, so no held item is ever rewritten. When it opens a connection
// again and when it tries a refused request again is the host's to decide
// (`wait`, `wake`); the default is a backoff.
// guide/03-source-hub-link.html shows the link running, and
// guide/14-reconnect-and-upgrade.html shows a reconnect and a hub upgrade.
//
// @tt-about link
import { EMPTY, NO_VIEWERS, relations_of, retryable, source_error } from './doc.mjs';
import { DOC_FIELDS, ERROR_CLASSES, pushed_referent_ids, wire_id, parse_wire_id } from './wire.mjs';
import { world } from './engine.mjs';

const { transaction } = world;

/** @typedef {import('./store.mjs').Store} Store */
/** @typedef {import('./doc.mjs').DocError} DocError */
/** @typedef {import('./doc.mjs').Doc} BaseDoc */
/** @typedef {BaseDoc & {members?: readonly Ref[]}} Doc a collection also holds `members`, pointers to its member docs */
/** @typedef {ReturnType<typeof setTimeout>} Timer */
/** @typedef {import('./hub-common.mjs').WireError} ErrorInfo */
/** @typedef {import('./doc.mjs').Version} Version */
/** @typedef {import('./hub-common.mjs').OwnerVersion} OwnerVersion */
/** @typedef {import('./doc.mjs').Ref} Ref */
/** @typedef {import('./doc.mjs').Append} Append */
/** @typedef {import('./doc.mjs').Stream} Stream */
/** @typedef {{result: unknown, versions: OwnerVersion[]}} MethodAnswer */

// The wire's messages (protocol/wire.md).
/**
 * @typedef {{type: 'sub'|'unsub'|'method'|'flux'|'unflux', kind: string, key: string, req?: string, name?: string,
 *   params?: import('./hub-common.mjs').ActionParams, version?: Version|null, push_members?: boolean, offset?: {stream: string, end: number},
 *   field?: string, value?: unknown}} Request
 */
/** @typedef {{type: 'viewed'|'leaving', kind: string, key: string}} Presence */
/** @typedef {{type: 'welcome', ver_base: string, build: string, actor: string, session?: string, tab?: string}} WelcomeMessage */
/**
 * @typedef {{kind: string, key: string, data?: unknown, patch?: unknown, base?: number, gone?: true, append?: Append,
 *   pushed?: true, members?: Ref[], flux?: Record<string, {by: string, value: unknown}>|null,
 *   viewers?: string[]|null, lock?: {why?: string}|null, not_live?: {why?: string}|null, deriving?: true,
 *   tentative?: true, by?: string}} Change
 */
/** @typedef {import('./hub-common.mjs').TxMessage<Change>} TxMessage */
/** @typedef {{type: 'upstream', owner: string, down: {why: string}|null}} UpstreamMessage a `down` always says why (rule 21) */
/** @typedef {{type: 'ready', id: number, version?: Version, unchanged?: true}} ReadyAnswer */
/** @typedef {{type: 'nosub', id: number, error: ErrorInfo}} NosubAnswer */
/** @typedef {{type: 'result', id: number, result?: unknown, error?: ErrorInfo, versions?: OwnerVersion[]}} ResultAnswer */
/** @typedef {ReadyAnswer|NosubAnswer|ResultAnswer} Answer */
/** @typedef {WelcomeMessage|TxMessage|UpstreamMessage|Answer|{type: 'offline'}|{type: 'ack', id: number}|{type: 'working', id: number}} HubMessage */

/** @typedef {{send: (msg: object) => void, close: (code?: number, reason?: string) => void}} Socket */
/** @typedef {{on_message: (msg: HubMessage) => void, on_close: (e?: {code: number, reason?: string}) => void}} Handlers */
/** @typedef {(handlers: Handlers) => Socket} Transport */
/** @typedef {(q: {what: 'reconnect'|'request', attempt: number, error?: ErrorInfo}) => number|null} Wait */

/**
 * One connection. `actor` comes from its own welcome and stays through handover. `subs`, `asked`,
 * `refs_only` and `dropped` are doc ids; `dropped` are the docs evicted while it drained.
 * @typedef {{actor: string|null, welcomed: boolean, offline: boolean, closed: boolean, handover: boolean,
 *   subs: Set<string>, asked: Set<string>, refs_only: Set<string>, dropped: Set<string>, watch: Timer|null, ack: Timer|null,
 *   hello: Timer|null, t: Socket|null}} Conn
 */
/**
 * One request. `acked` is set for a method only: `false` while its `ack` is awaited, `true` once
 * it came, `null` when answered without one. `sent` is when the method was written (ms). `mark` is
 * where the doc's stream stood when a resume was sent. `nth` numbers the `flux` and `unflux` calls
 * of the doc field. `lost` is the version of the last change that could not be applied while the sub
 * was open, a `tx` before it being lost; absent or `null` when there was none. `unread` is set while
 * the last word on the sub's connection is that the doc's source cannot read it, and no `gone` since.
 * `aborted` is set once a method's signal aborts: it is never written after that. `standing` is what
 * a `flux` or an `unflux` makes of its field.
 * @typedef {{msg: Request, doc: Doc, resolve: (answer?: MethodAnswer) => void, reject: (error: ErrorInfo) => void,
 *   conn: Conn|null, tries: number, nth?: number, mark?: {stream: string, end: number, count: number}|null,
 *   acked?: boolean|null, sent?: number, lost?: OwnerVersion|null, unread?: boolean, aborted?: boolean,
 *   standing?: Standing}} Entry
 */
/**
 * A fluxed value, or with `unflux` the withdrawal of one, which has no value and is never sent
 * again as a flux. `prior` is what stood before it, until the hub accepts it; `conn` is the
 * connection it was last written on; `dropped` is set when the hub never took it, and `refusal` is
 * the hub's error when it refused it for good.
 * @typedef {{doc: Doc, field: string, value?: unknown, unflux?: true, prior?: Standing, conn?: Conn,
 *   dropped?: boolean, refusal?: ErrorInfo}} Standing
 */
/**
 * What differs between the request types. `subscribes` feeds a doc, `releases` ends that, and
 * `first` goes ahead of every other request on a new connection. `created` runs when the request is
 * made; `unsent` ends one that must not go out and says so; `prepare` completes the message and
 * `sent` follows its write; `retried` runs when it is to be tried again; `unsendable` marks a type
 * whose unwritten request is rejected and dropped, its values being the caller's (`flux` checks
 * its value before it makes a request).
 * @typedef {{subscribes?: true, releases?: true, first?: true, created?: (link: Link, entry: Entry) => void,
 *   unsent?: (link: Link, entry: Entry) => boolean, prepare?: (link: Link, conn: Conn, entry: Entry) => void,
 *   sent?: (link: Link, conn: Conn, id: number, entry: Entry) => void, retried?: (link: Link, entry: Entry) => void,
 *   unsendable?: (link: Link, entry: Entry) => void,
 *   answer: (link: Link, conn: Conn, entry: Entry, msg: Answer) => void}} RequestKind
 */
/**
 * What the link holds of one doc. `refs_only` counts holds that want no members. `actor` is the
 * actor under which its stored fields were received, or null when their origins differ or are unknown.
 * @typedef {{doc: Doc, actor: string|null, owner: string|null, by: string|null, resync: boolean,
 *   sub: Entry|null, grace: Timer|null, refs_only: number}} Meta
 */
/**
 * A doc from a local cache (`Link.restore`).
 * @typedef {{kind: string, key: string, owner: string|null, version: Version, data: unknown, members?: Ref[],
 *   stream?: Omit<Stream, 'more'> & {more?: boolean}}} Restored
 */
/**
 * A doc in the reference replayer's shape (`Link.model`).
 * @typedef {{owner: string|null, version: Version|null, data: unknown, cached: boolean, gone: boolean,
 *   members: readonly Ref[]|null, flux: Record<string, {by: string, value: unknown}>|null, viewers: readonly string[]|null,
 *   lock: {why?: string}|null, not_live: {why?: string}|null, unreachable: {why?: string}|null,
 *   deriving: boolean, tentative: boolean, by: string|null, error: DocError|null,
 *   stream: Stream|null}} Model
 */

/** The first reconnect waits nothing; each failure after it doubles from this (ms). */
export const RETRY_MS = 500;
/** The longest wait between reconnects (ms). */
export const RETRY_MAX_MS = 30_000;
/** A connection with open requests that delivers no message this long is dead; a hub's `working` is one (wire rule 18). */
export const SILENCE_MS = 60_000;
/** A connection not welcomed this long after it was opened is closed and tried again (ms; wire rule 13). */
export const WELCOME_MS = 10_000;
/** How long a pushed doc no reader asked for is kept before it is released (ms). */
export const PUSH_GRACE_MS = 1000;
/** The least time a method may wait for its `ack` before the connection counts as dead (ms; wire rule 9). */
export const ACK_MIN_MS = 1000;
/** How often a `transient` refusal of an idempotent request is tried again. */
export const RETRIES = 3;

/**
 * The default `wait` of a link: the first reconnect at once, each later one
 * doubling from `retry_ms` up to `retry_max_ms`; a refused request after
 * `retry_ms`, doubling.
 * @param {{retry_ms?: number, retry_max_ms?: number}} [options]
 * @returns {Wait}
 */
export function backoff({ retry_ms = RETRY_MS, retry_max_ms = RETRY_MAX_MS } = {}) {
  return ({ what, attempt }) => (what === 'reconnect'
    ? (attempt === 1 ? 0 : Math.min(retry_ms * 2 ** (attempt - 2), retry_max_ms))
    : retry_ms * 2 ** (attempt - 1));
}

/**
 * A `wait` for a host that tries again on its own events: the link holds every
 * reconnect and every refused request until the host calls `link.wake()`. One
 * request goes at once: the one a stopping hub refused unrun (wire rule 13).
 * The link has opened the next connection by then, and the request waits for
 * that connection's `welcome`. The first connection after an `offline` is the
 * link's own and asks no policy; a later one, after that one was refused or
 * said `offline` itself, is held like any reconnect.
 * @type {Wait}
 */
export const on_wake = ({ what, error }) => (what === 'request' && error?.why === 'offline' ? 0 : null);

// What `wait` is told of a reconnect that follows a hub's `offline` (rule 13).
const OFFLINE = Object.freeze({ class: 'transient', why: 'offline' });
const id_of = (/** @type {Ref} */ ref) => wire_id(ref); // of a doc too: it has `kind` and `key`
// The key of `fluxing` and `flux_calls`: one doc field.
const flux_key = (/** @type {Ref} */ doc, /** @type {string} */ field) => JSON.stringify([id_of(doc), field]);
// `value` as the wire carries it (JSON), detached from the caller's object; throws for one it cannot.
const as_wire = (/** @type {unknown} */ value) => {
  const text = JSON.stringify(value);
  if (text === undefined) throw new TypeError(`JSON cannot carry a value of type ${typeof value}`);
  return JSON.parse(text);
};
const same = (/** @type {Version|null|undefined} */ a, /** @type {Version|null|undefined} */ b) => !!a && !!b && a.ver_base === b.ver_base && a.ver_g === b.ver_g;
const now = () => globalThis.performance?.now() ?? Date.now();

/**
 * A transport over the global `WebSocket` (the browser's, or Node 22's): one
 * JSON object per text frame.
 * @param {string|URL} url
 * @param {{WebSocket?: typeof WebSocket}} [options]
 * @returns {Transport}
 */
export function websocket_transport(url, { WebSocket: WS = globalThis.WebSocket } = {}) {
  return ({ on_message, on_close }) => {
    const ws = new WS(url);
    let closed = false;
    ws.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { ws.close(4007, 'not JSON'); return; }
      on_message(msg);
    };
    ws.onclose = (e) => { if (!closed) { closed = true; on_close({ code: e.code, reason: e.reason }); } };
    ws.onerror = () => {};
    return {
      send: (msg) => ws.send(JSON.stringify(msg)),
      close: (code = 1000, reason = '') => ws.close(code, reason),
    };
  };
}

/**
 * The link of one tab. `transport({on_message, on_close})` opens a connection
 * and returns `{send(msg), close(code)}`; `build` is the page's, and a
 * `welcome` naming another calls `on_reload(build)` once. `tab` names this page
 * load in each action's `req` (random by default). `on_doc(doc, actor)` hears each doc a `tx`
 * changed, each whose resume was confirmed and each whose `sub` was answered `not_found` or `denied`.
 * For persistence, `actor` names the confirming connection's actor when the contents came from
 * that actor, and is null otherwise. For a refusal, it names the answering connection's actor.
 * The link becomes `store.source`.
 *
 * `wait({what, attempt, error})` is the host's retry policy. The link calls it
 * when it has no connection left (`what: 'reconnect'`, `attempt` 1 for the
 * first) and when a request was refused `transient` (`what: 'request'`,
 * `error` the refusal). A number is how many ms the link waits before it
 * tries; `null` makes it wait for `wake()`. The default is `backoff` over
 * `retry_ms` and `retry_max_ms`; `on_wake` leaves every attempt to the host.
 * On a hub's `offline` the link opens the next connection at once, as attempt
 * 1, without asking. When that connection is refused, or is welcomed and says
 * `offline` before anything else, the next is asked of `wait` as attempt 2,
 * with `error` `{class: 'transient', why: 'offline'}`, and so on until a
 * connection delivers something after its `welcome`.
 * `welcome_ms`, `silence_ms` and `ack_min_ms` are the protocol's deadlines
 * for a connection that is open: each closes a dead one, none opens the next,
 * and no `wait` changes them.
 */
export class Link {
  #sets_agent = false;

  // A `flux` and an `unflux` are each a change of one field's mark.
  /** @type {RequestKind} */
  static #FIELD_CHANGE = {
    created: (link, entry) => { entry.nth = link.flux_calls.get(flux_key(entry.doc, /** @type {string} */ (entry.msg.field))); },
    unsent: (link, entry) => {
      if (!link.#superseded(entry)) {
        // A new connection sends a standing flux again also while its first request waits or is open on
        // the old one. Once the hub refused it there, that first request would undo what was restored.
        const refusal = entry.standing?.refusal;
        if (refusal === undefined) return false;
        entry.reject(refusal);
        return true;
      }
      // An unsent withdrawal is not a refused one: the caller was told it was made.
      if (entry.standing?.unflux) link.#flux_accepted(entry.standing);
      else if (entry.standing && !entry.standing.conn) entry.standing.dropped = true;
      entry.resolve();
      return true;
    },
    sent: (link, conn, id, entry) => { if (entry.standing) entry.standing.conn = conn; },
    answer: (link, _conn, entry, msg) => {
      if (!link.#failed(entry, msg)) {
        if (entry.standing) link.#flux_accepted(entry.standing);
        entry.resolve();
      } else {
        const error = /** @type {ErrorInfo} */ (/** @type {ResultAnswer} */ (msg).error);
        if (entry.standing && !link.#refused_offline(error)) link.#flux_refused(entry.standing, error);
      }
    },
  };

  /** @type {Readonly<Record<Request['type'], RequestKind>>} */
  static #REQUESTS = {
    sub: {
      subscribes: true,
      created: (link, entry) => link.#sub_created(entry),
      unsent: (link, entry) => link.#sub_unsent(entry),
      prepare: (link, conn, entry) => link.#sub_prepare(conn, entry),
      sent: (link, conn, id, entry) => link.#sub_sent(id, entry),
      retried: (link, entry) => link.#sub_retried(entry),
      answer: (link, conn, entry, msg) => link.#sub_answer(conn, entry, msg),
    },
    unsub: { releases: true, answer: (link, conn, entry) => link.#unsub_answer(conn, entry) },
    method: {
      sent: (link, conn, id, entry) => link.#method_sent(conn, entry),
      unsendable: () => {},
      unsent: (link, entry) => !!entry.aborted,
      answer: (link, conn, entry, msg) => link.#method_answer(entry, msg),
    },
    flux: {
      ...Link.#FIELD_CHANGE,
      first: true,
    },
    unflux: Link.#FIELD_CHANGE,
  };

  /**
   * @param {{store: Store, transport: Transport, build?: string|null, on_reload?: (build: string) => void,
   *   on_doc?: (doc: Doc, actor: string|null) => void, tab?: string, retry_ms?: number, retry_max_ms?: number, silence_ms?: number,
   *   push_grace_ms?: number, ack_min_ms?: number, welcome_ms?: number, wait?: Wait}} options
   */
  constructor({ store, transport, build = null, on_reload = () => {}, on_doc = () => {}, tab = globalThis.crypto.randomUUID(),
    retry_ms = RETRY_MS, retry_max_ms = RETRY_MAX_MS, silence_ms = SILENCE_MS, push_grace_ms = PUSH_GRACE_MS, ack_min_ms = ACK_MIN_MS,
    welcome_ms = WELCOME_MS, wait = backoff({ retry_ms, retry_max_ms }) }) {
    this.store = store;
    this.transport = transport;
    this.build = build;
    this.on_reload = on_reload;
    this.on_doc = on_doc;
    this.tab = tab;
    this.retry_ms = retry_ms;
    this.retry_max_ms = retry_max_ms;
    this.silence_ms = silence_ms;
    this.push_grace_ms = push_grace_ms;
    this.ack_min_ms = ack_min_ms;
    this.welcome_ms = welcome_ms;
    this.wait = wait;
    store.source = this;
    this.ids = 0;
    this.reqs = 0; // actions named so far: each `req` is `<tab>.<n>`
    /** @type {number|null} */
    this.srtt = null; // the smoothed time from a method to its ack (ms)
    this.ack_wait = ack_min_ms; // the least ack wait: doubled by each connection closed for a missing ack (ms)
    /** @type {Conn[]} */
    this.conns = []; // live connections, oldest first
    /** @type {Conn|null} */
    this.current = null; // where new work goes: the newest connection
    /** @type {Map<number, Entry>} */
    this.open = new Map(); // id → request entry
    /** @type {Entry[]} */
    this.backlog = []; // request entries waiting for the current connection's welcome
    /** @type {Map<string, number>} */
    this.wants = new Map(); // doc id → the store's holds
    /** @type {Map<string, number>} */
    this.viewing = new Map(); // doc id → viewed without leaving
    /** @type {Map<string, Standing>} */
    this.fluxing = new Map(); // [doc id, field] → Standing: fluxed, or unfluxed with no answer yet
    /** @type {Map<string, number>} */
    this.flux_calls = new Map(); // [doc id, field] → the `flux` and `unflux` calls made of it
    /** @type {Map<string, Meta>} */
    this.meta = new Map(); // doc id → Meta
    /** @type {Set<string>} */
    this.deferred = new Set(); // doc ids held with no sub of their own: an open sub that names each owes it as a push
    /** @type {Map<string, string>} */
    this.owners = new Map(); // owner → the ver_base of its current txs
    /** @type {Map<string, Set<string>>} */
    this.retired = new Map(); // owner → runs a later tx superseded, including versions held from cache
    /** @type {Map<string, string[]>} */
    this.runs = new Map(); // owner → every ver_base learned of it, oldest first: from its txs, an `unchanged` and action answers
    /** @type {Map<string, Map<Conn, string>>} */
    this.down = new Map(); // owner → conn → why: the hub on `conn` said it cannot reach it (rule 21)
    /** @type {number[]} */
    this.resent = []; // ids a dead connection left open (rule 14): each sent again, but a sub nobody holds and an aborted method
    this.reload = false;
    /** @type {string|null} */
    this.actor = null;
    /** @type {string|null} */
    this.session_key = null; // the keys of this connection's session and tab docs, when the hub has them (gad/session.mjs)
    /** @type {string|null} */
    this.tab_key = null;
    this.skipped = 0; // changes of a kind the store does not know
    this.failures = 0;
    /** @type {Timer|null} */
    this.timer = null; // the reconnect that waits its time
    this.held = false; // a reconnect waits for `wake`
    this.handover = false; // a hub said `offline`, and no connection since has delivered anything after its welcome
    /** @type {Map<Entry, Timer|null>} */
    this.waiting = new Map(); // refused request entry → its timer, null while it waits for `wake`
    this.stopped = false;
  }

  /** Opens the first connection. A link already running is left as it is, also one whose reconnect waits. */
  start() {
    this.stopped = false;
    if (!this.current && this.timer === null && !this.held) this.#connect();
    return this;
  }

  /**
   * Closes every connection and opens none again. No attempt that waited runs:
   * a refused request joins the others that wait for the next `start`.
   */
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
    this.held = false;
    this.handover = false;
    for (const [entry, timer] of this.waiting) { clearTimeout(timer); this.backlog.push(entry); }
    this.waiting.clear();
    for (const conn of [...this.conns]) { conn.t?.close(1000, 'stopped'); this.#closed(conn); }
  }

  /**
   * The host's event: every attempt that waits is made now, whether `wait`
   * held it or gave it a time. A reconnect opens one connection, and none
   * while one is open or opening and has not said `offline`; each refused request is sent once, in the
   * order they were refused. A stopped link does nothing.
   */
  wake() {
    if (this.stopped) return;
    if (!this.#usable() && (this.timer !== null || this.held)) this.#connect();
    for (const entry of [...this.waiting.keys()]) {
      this.#unwait(entry);
      this.#dispatch(entry);
    }
  }

  // ── the store's source ──────────────────────────────────────────────

  /**
   * A store hold on `doc`: the first sends `sub`, a resume when the doc holds a version.
   * @param {Doc} doc
   * @param {{push_members?: boolean}} [options]
   */
  sub(doc, { push_members = true } = {}) {
    const id = id_of(doc);
    const n = this.#holds(id) + 1;
    this.wants.set(id, n);
    const m = this.#meta(doc);
    if (!push_members) m.refs_only++;
    if (n > 1) { this.#update_member_delivery(doc); return; }
    this.#end_grace(m);
    if (this.#on_wire(id)) { this.#update_member_delivery(doc); return; }
    // Rule 6: a doc with no data that a sub still open names comes pushed before that sub's
    // answer, which asks for it then if it did not (`#answer`). Meanwhile it is loading, as a doc
    // on the wire. A doc with data is resumed at once, by its version.
    if (push_members && world.withoutRecording(() => doc.data) === undefined && this.#owed(id)) {
      this.deferred.add(id);
      this.#mark_loading(doc, () => this.#holds(id) > 0);
      return;
    }
    this.#subscribe(doc);
  }

  /**
   * A store hold ends; the last sends `unsub`. Also releases a pushed doc no hold asked for.
   * @param {Doc} doc
   * @param {{push_members?: boolean}} [options]
   */
  unsub(doc, { push_members = true } = {}) {
    const id = id_of(doc);
    const n = this.#holds(id);
    const m = this.#meta(doc);
    if (!push_members && m.refs_only > 0) m.refs_only--;
    if (n > 1) { this.wants.set(id, n - 1); this.#update_member_delivery(doc); return; }
    this.wants.delete(id);
    this.store.trace?.released(doc);
    m.refs_only = 0;
    this.#end_grace(m);
    // A refused sub that waits to be tried again is not out: it ends here, unsent, since the host
    // may never wake it. A resume owed with no sub out is never sent now either: the next welcome
    // resumes only held docs.
    const wired = this.#on_wire(id); // read before that sub ends: its `unsub` is still said
    const refused = m.sub;
    if (refused && this.#unwait(refused)) this.#sub_unsent(refused);
    else if (!refused) this.#end_resume(m);
    // An asked doc the hub does not subscribe, refused `not_found` or gone since, is one the hub
    // would push when its owner makes it: the `unsub` ends that too.
    if (wired || this.#live_has('asked', id)) this.#request({ type: 'unsub', kind: doc.kind, key: doc.key }, doc);
  }

  /**
   * Internal to Gad's modules. The holds counted for `doc`, and whether a pushed one waits out its grace.
   * @param {Doc} doc
   */
  holding(doc) {
    const id = id_of(doc);
    return { holds: this.#holds(id), grace: !!this.meta.get(id)?.grace };
  }

  // The store's holds of the doc.
  /** @param {string} id */
  #holds(id) {
    return this.wants.get(id) ?? 0;
  }

  /**
   * Internal to Gad's modules. The owner of `doc` as the source last named it, or null.
   * @param {Doc} doc
   */
  owner_of(doc) {
    return this.meta.get(id_of(doc))?.owner ?? null;
  }

  /**
   * The wire's `method`: resolves `{result, versions}`, rejects `{class, why}`.
   * An aborted `signal` rejects `transient` `aborted`, and the request is not written after that. A
   * method already written may have run, so only a dry run is still aborted then; any other ignores
   * the signal and settles with its answer.
   * @param {Doc} doc
   * @param {string} name
   * @param {import('./hub-common.mjs').ActionParams} params
   * @param {{version?: Version|null, signal?: AbortSignal}} [options]
   * @returns {Promise<MethodAnswer>}
   */
  method(doc, name, params, { version = null, signal } = {}) {
    return new Promise((resolve, reject) => {
      const abort = () => reject(Object.assign(new Error('aborted'), { class: 'transient', why: 'aborted' }));
      // An aborted signal fires no more events: the request is never made.
      if (signal?.aborted) { abort(); return; }
      const req = `${this.tab}.${++this.reqs}`;
      const entry = this.#request({ type: 'method', req, name, kind: doc.kind, key: doc.key, params, version }, doc, { resolve, reject });
      signal?.addEventListener('abort', () => {
        if (entry.sent !== undefined && params.dry_run !== true) return;
        entry.aborted = true;
        entry.resolve = entry.reject = () => {};
        abort();
      }, { once: true });
    });
  }

  /** Another field change from this actor is coming (`flux`); `unflux` takes it back. */
  /**
   * Says another change of `field` is about to come from this actor, with `value`. It stands
   * until `unflux`, and is sent again on every new connection, as presence is: a hub ends a
   * closed connection's flux.
   * A later `flux` or `unflux` of the field replaces one not yet sent again: that one resolves unsent.
   * A refused one rejects, and what stood before it stands again.
   * A `value` the wire cannot carry rejects `{class: 'internal'}` and leaves the standing one.
   * An undefined `field` rejects a `TypeError`.
   * @param {Doc} doc
   * @param {{field: string, value: unknown}} change
   * @returns {Promise<void>}
   */
  flux(doc, { field, value }) {
    if (field === undefined) return Promise.reject(new TypeError(`${doc.id}: flux needs a field`));
    const f = flux_key(doc, field);
    /** @type {Standing} */
    let standing;
    try { standing = { doc, field, value: as_wire(value) }; } catch (error) { return Promise.reject({ class: 'internal', why: String(error) }); }
    this.#stand(f, standing);
    return new Promise((resolve, reject) => this.#request_flux(standing, { resolve: () => resolve(), reject }));
  }

  /**
   * An undefined `field` rejects a `TypeError`.
   * @param {Doc} doc
   * @param {string} field
   * @returns {Promise<void>}
   */
  unflux(doc, field) {
    if (field === undefined) return Promise.reject(new TypeError(`${doc.id}: unflux needs a field`));
    const f = flux_key(doc, field);
    /** @type {Standing} */
    const standing = { doc, field, unflux: true };
    this.#stand(f, standing);
    return new Promise((resolve, reject) => this.#request({ type: 'unflux', kind: doc.kind, key: doc.key, field }, doc, { resolve: () => resolve(), reject, standing }));
  }

  /**
   * Puts a new mark over the one standing on the field and counts the call, which `#superseded` reads.
   * @param {string} f the `flux_key` of the field
   * @param {Standing} standing
   */
  #stand(f, standing) {
    standing.prior = this.fluxing.get(f);
    this.fluxing.set(f, standing);
    this.flux_calls.set(f, (this.flux_calls.get(f) ?? 0) + 1);
  }

  /**
   * Presence: `viewed` and `leaving`, counted, re-sent on every new connection.
   * @param {Doc} doc
   */
  viewed(doc) {
    const id = id_of(doc);
    const n = (this.viewing.get(id) ?? 0) + 1;
    this.viewing.set(id, n);
    if (n === 1) this.#presence({ type: 'viewed', kind: doc.kind, key: doc.key });
  }

  /** @param {Doc} doc */
  leaving(doc) {
    const id = id_of(doc);
    const n = (this.viewing.get(id) ?? 0) - 1;
    if (n > 0) { this.viewing.set(id, n); return; }
    if (n < 0) return;
    this.viewing.delete(id);
    this.#presence({ type: 'leaving', kind: doc.kind, key: doc.key });
  }

  /**
   * Whether an action's answered `versions` show on `doc` (the store's settling
   * rule): `undefined` for a doc the link does not feed; `true` when the doc's
   * owner is not among them, or no resume of the doc is owed (rule 10: the
   * answer follows every `tx` it caused on this connection), or the doc holds
   * that version or one of a newer `ver_base`; `false` until its resume lands.
   * A `sub` of the doc that is open or waiting is an owed resume too: the hub
   * subscribes the doc only when it answers, so the answer may precede the `tx`.
   * An answer that came `outside` this connection (an action sent by
   * `doc.action`'s `via`) has no such order, so only the version held counts:
   * `false` until the `tx` or a resume brings it.
   * @param {Doc} doc
   * @param {OwnerVersion[]} versions
   * @param {{outside?: boolean}} [options]
   * @returns {boolean|undefined}
   */
  settled(doc, versions, { outside = false } = {}) {
    const m = this.meta.get(id_of(doc));
    if (!m || m.owner === null) return undefined;
    const v = versions.find((x) => x.owner === m.owner);
    if (!v || (!outside && !m.resync && !m.sub)) return true;
    return this.#reached({ held: doc.version, wanted: v });
  }

  // Whether `held`, a version of the same owner, is `wanted` or a later one. A `ver_base` says nothing
  // of its age, so two are compared by the order the link learned them in: one it hears of first in
  // `wanted` is newer than any it holds, and a held one it never learned counts as older.
  /** @param {{held: Version|null, wanted: OwnerVersion}} versions */
  #reached({ held, wanted }) {
    if (held === null) return false;
    if (held.ver_base === wanted.ver_base) return held.ver_g >= wanted.ver_g;
    const runs = this.#learn_run(wanted);
    return runs.indexOf(held.ver_base) > runs.indexOf(wanted.ver_base);
  }

  // The resume the link owed a doc ends without its data: the doc was refused, or nobody holds it any
  // more. An answered action that waited for it is checked again.
  /** @param {Meta} m */
  #end_resume(m) {
    m.resync = false;
    this.store.recheck(m.doc);
  }

  /**
   * @param {{owner: string, ver_base: string}} run
   * @returns {string[]} the owner's runs, `ver_base` among them
   */
  #learn_run({ owner, ver_base }) {
    let runs = this.runs.get(owner) ?? [];
    if (!runs.includes(ver_base)) this.runs.set(owner, runs = [...runs, ver_base]);
    return runs;
  }

  /**
   * Docs restored from a local cache, `[{kind, key, owner, version, data,
   * members?, stream?}]`, `stream` being `{id, at, end, items, more?}`: shown `cached`, never acted on, each until its own resume is
   * answered or a `tx` carries it (rule 15). A list's answer confirms no member.
   * @param {Restored[]} entries
   * @param {string|null} [actor] the user scope the entries were read from
   */
  restore(entries, actor = null) {
    transaction(() => {
      for (const e of entries) {
        let doc;
        try { doc = this.store.peek(e.kind, e.key); } catch { this.skipped++; continue; }
        const m = this.#meta(doc);
        m.owner = e.owner;
        m.actor = actor;
        this.#mark(m);
        const change = { data: e.data, version: e.version, cached: true };
        if (e.members) change.members = e.members;
        if (e.stream) change.append = { stream: e.stream.id, at: e.stream.at, end: e.stream.end, items: e.stream.items, more: e.stream.more };
        this.store.apply(doc, change);
      }
    });
  }

  /** The docs a resume is owed for, as `kind/key`, sorted. */
  get resync() {
    return [...this.meta].filter(([, m]) => m.resync).map(([id]) => id).sort();
  }

  /**
   * What the link holds of `doc`, in the reference replayer's doc shape.
   * @param {Doc} doc
   * @returns {Model}
   */
  model(doc) {
    const m = this.meta.get(id_of(doc));
    /**
     * @template {object} T
     * @param {T} v a field; an empty one stands for none
     * @returns {T|null}
     */
    const blank = (v) => (Object.keys(v).length ? v : null);
    return {
      owner: m?.owner ?? null, version: doc.version, data: (doc.gone ? doc.doc_old : doc.data) ?? null,
      cached: doc.cached, gone: doc.gone, members: doc.members ?? null, flux: blank(doc.flux), viewers: blank(doc.viewers),
      lock: doc.lock, not_live: doc.not_live, unreachable: doc.unreachable, deriving: doc.deriving, tentative: doc.tentative, by: m?.by ?? null, error: doc.error,
      stream: doc.stream && { id: doc.stream.id, at: doc.stream.at, end: doc.stream.end, items: [...doc.stream.items], more: doc.stream.more },
    };
  }

  // ── connections ──────────────────────────────────────────────────────

  #connect() {
    clearTimeout(this.timer);
    this.timer = null;
    this.held = false;
    /** @type {Conn} */
    const conn = { actor: null, welcomed: false, offline: false, closed: false, handover: this.handover, subs: new Set(), asked: new Set(), refs_only: new Set(), dropped: new Set(), watch: null, ack: null, hello: null, t: null };
    this.conns.push(conn);
    this.current = conn;
    if (!this.conns.some((c) => c.welcomed && !c.closed)) this.#net('connecting');
    // A connection has no open requests before its welcome, so `#watch` never times it: a hub that accepts
    // and says nothing would hold the link for good. This closes it; `#closed` asks `wait` for the next.
    conn.hello = setTimeout(() => {
      if (conn.closed || conn.welcomed) return;
      this.#drop(conn, 'no welcome');
    }, this.welcome_ms);
    try {
      conn.t = this.transport({ on_message: (msg) => this.#receive(conn, msg), on_close: (e) => this.#closed(conn, e) });
    } catch {
      this.#closed(conn);
    }
  }

  // Asks the host when to open the next connection. `error` says why, when a hub said so.
  /** @param {ErrorInfo} [error] */
  #reconnect(error) {
    if (this.stopped || this.timer !== null || this.held) return;
    this.failures++;
    const ms = this.wait({ what: 'reconnect', attempt: this.failures, error });
    if (typeof ms !== 'number') { this.held = true; return; }
    this.timer = setTimeout(() => { this.timer = null; if (!this.stopped && !this.#usable()) this.#connect(); }, ms);
  }

  // Whether new work has a connection to go to or wait for: one open or opening that has not said `offline`.
  #usable() {
    return !!this.current && !this.current.offline;
  }

  /** @param {'connecting'|'up'|'down'} state */
  #net(state) {
    if (world.withoutRecording(() => this.store.net.link) !== state) transaction(() => { this.store.net.link = state; });
  }

  /**
   * @param {Conn} conn
   * @param {HubMessage} msg
   */
  #receive(conn, msg) {
    if (conn.closed) return;
    clearTimeout(conn.watch);
    conn.watch = null;
    this.#watch(conn);
    if (msg.type === 'welcome') return this.#welcome(conn, msg);
    if (msg.type === 'offline') {
      conn.offline = true;
      if (conn !== this.current) return;
      // Rule 13. The first connection after an `offline` opens at once: it is attempt 1, and the
      // host is not asked. A connection opened for a handover that says `offline` itself, having
      // delivered nothing else, is that attempt failed: a hub that stops before its successor
      // starts, still accepting. The next is the host's to time, or a tab would connect in a loop.
      if (conn.handover) return this.#reconnect(OFFLINE);
      this.handover = true;
      this.failures = 1;
      this.#connect();
      return;
    }
    // Anything else after the welcome proves the connection works: the handover is over.
    if (conn.handover && conn.welcomed && !conn.offline) {
      conn.handover = false;
      this.handover = false;
      this.failures = 0;
      this.#end_handover();
    }
    if (msg.type === 'tx') return this.#tx(conn, msg);
    if (msg.type === 'upstream') return this.#upstream(conn, msg);
    if (msg.type === 'ack') return this.#acked(conn, msg.id);
    // Rule 18: the hub is still serving that request. It answers nothing: `#watch` above counted
    // it, as it counts every message, as this connection being alive.
    if (msg.type === 'working') return;
    const entry = this.open.get(msg.id);
    if (!entry || entry.conn !== conn) return; // not ours: a hub defect, never applied
    this.open.delete(msg.id);
    if (entry.acked === false) entry.acked = null; // answered: no ack is awaited any more
    this.#watch(conn);
    Link.#REQUESTS[entry.msg.type].answer(this, conn, entry, msg);
  }

  // A doc nothing asks for is owed no resume, so one asked for from here on is not handed over.
  #end_handover() {
    transaction(() => {
      for (const [id, m] of this.meta) if (!this.wants.has(id) && m.doc.handover) this.store.set_facts(m.doc, { handover: false });
    });
  }

  /**
   * @param {Conn} conn
   * @param {WelcomeMessage} msg
   */
  #welcome(conn, msg) {
    conn.actor ??= msg.actor;
    conn.welcomed = true;
    clearTimeout(conn.hello);
    conn.hello = null;
    // A welcome ends a run of failures, except during a handover: a stopping hub welcomes too.
    if (!conn.handover) this.failures = 0;
    // A host can set its own agent even when it happens to match the first actor.
    this.#sets_agent = this.store.agent === null || (this.#sets_agent && this.store.agent === this.actor);
    if (this.#sets_agent) this.store.agent = msg.actor;
    this.actor = msg.actor;
    this.session_key = msg.session ?? null;
    this.tab_key = msg.tab ?? null;
    if (this.build !== null && msg.build !== this.build && !this.reload) {
      this.reload = true;
      this.on_reload(msg.build);
    }
    this.#net('up');
    if (conn !== this.current) return;
    // Drop unused cached subscriptions before resuming so a reconnect or handover does not
    // resubscribe idle docs.
    this.#drop_idle();
    // Every flux goes first (rule 22). The hub holds a standing mark under the closed connection
    // until the flux arrives, and a resume served before that sends the tab its own mark.
    const backlog = this.backlog.splice(0);
    this.#send_flux(backlog.filter((e) => Link.#REQUESTS[e.msg.type].first));
    // Then the subs: a resume of each held doc that is on no working connection, and the subs
    // that waited, each with the unsubs of its doc that waited ahead of it. Then presence, then the
    // other requests that waited, in their order.
    const rest = this.#send_subs(backlog.filter((e) => !Link.#REQUESTS[e.msg.type].first), this.#unfed(this.wants.keys()));
    for (const id of this.viewing.keys()) {
      const [kind, key] = parse_wire_id(id);
      this.#write(conn, { type: 'viewed', kind, key });
    }
    for (const entry of rest) this.#dispatch(entry);
  }

  // Sends the `flux` requests that waited, and again each standing flux that none of them carries.
  /** @param {Entry[]} waiting */
  #send_flux(waiting) {
    const carried = new Set(waiting.filter((e) => !this.#superseded(e)).map((e) => e.standing));
    for (const entry of waiting) this.#dispatch(entry);
    for (const standing of this.fluxing.values()) {
      if (!standing.unflux && !carried.has(standing)) this.#request_flux(standing);
    }
  }

  /**
   * @param {Standing} standing
   * @param {{resolve?: Entry['resolve'], reject?: Entry['reject']}} [settle]
   */
  #request_flux(standing, settle) {
    const { doc, field, value } = standing;
    this.#request({ type: 'flux', kind: doc.kind, key: doc.key, field, value }, doc, { ...settle, standing });
  }

  // The hub accepted a flux or an unflux: nothing before it can stand again.
  /** @param {Standing} standing */
  #flux_accepted(standing) {
    standing.prior = undefined;
    const f = flux_key(standing.doc, standing.field);
    if (standing.unflux && this.fluxing.get(f) === standing) this.fluxing.delete(f);
  }

  // The hub refused a flux or an unflux for good. When it is still the standing one, what stood before
  // it stands again, past those the hub never took.
  /**
   * @param {Standing} standing
   * @param {ErrorInfo} error
   */
  #flux_refused(standing, error) {
    standing.dropped = true;
    standing.refusal = error;
    const f = flux_key(standing.doc, standing.field);
    if (this.fluxing.get(f) !== standing) return;
    let prior = standing.prior;
    while (prior?.dropped) prior = prior.prior;
    if (!prior || (prior.unflux && !prior.prior)) { this.fluxing.delete(f); return; }
    this.fluxing.set(f, prior);
    // The old connection may still refuse this withdrawal after the new one refused its replacement.
    if (prior.unflux) return;
    // The hub restores a mark written on this live connection; one from another connection,
    // or restored after an offline connection refused it, goes out on the current one.
    const current = this.#ready();
    if (current && prior.conn !== current) this.#request_flux(prior);
  }

  // The order of subs, in one place. Sends a resume of each doc in `resumes` and each sub among
  // `waiting` as the entry it is, and returns the rest of `waiting` in its order. A sub goes out
  // after those of the docs its doc names (`names`), depth first: an answer that brings a doc whole
  // pushes only what the connection does not subscribe yet, so a held member or referent resumed
  // first is not sent a second time. An unsub that waits ahead of the sub of its doc goes out with
  // that sub, just before it: sent after it, the unsub would release what the sub had subscribed.
  // A sub that is not wanted (`#sub_wanted`) is not sent at all (`#dispatch`).
  /**
   * @param {Entry[]} waiting
   * @param {Doc[]} resumes
   * @returns {Entry[]}
   */
  #send_subs(waiting, resumes) {
    /** @type {Map<string, {doc: Doc, entries: Entry[]|null}>} */
    const subs = new Map(); // doc id → {doc, entries}; `entries` is null for a resume made here
    for (const doc of resumes) subs.set(id_of(doc), { doc, entries: null });
    /** @type {Map<Doc, Entry[]>} */
    const unsubs = new Map(); // doc → the unsubs of it met so far in `waiting`
    for (const entry of waiting) {
      const ahead = unsubs.get(entry.doc) ?? [];
      const kind = Link.#REQUESTS[entry.msg.type];
      if (kind.releases) unsubs.set(entry.doc, [...ahead, entry]);
      if (!kind.subscribes) continue;
      // A sub that is not wanted is not sent, so the unsubs ahead of it stay in their place.
      subs.set(id_of(entry.doc), { doc: entry.doc, entries: this.#sub_wanted(entry.doc) ? [...ahead, entry] : [entry] });
    }
    /** @type {Set<Entry>} */
    const sent = new Set();
    const send = (/** @type {string} */ id) => {
      const sub = subs.get(id);
      if (!sub) return;
      subs.delete(id);
      for (const named of names(sub.doc, this.#push_members(id))) send(named);
      if (!sub.entries) this.#subscribe(sub.doc);
      for (const entry of sub.entries ?? []) {
        sent.add(entry);
        this.#dispatch(entry);
      }
    };
    for (const id of [...subs.keys()]) send(id);
    return waiting.filter((entry) => !sent.has(entry));
  }

  // Rule 21: the hub cannot reach an owner, or can again. It is said once for the owner, with no
  // version, and every doc held of that owner shows it. `down: null` clears only what its own
  // connection said: while two connections are open, what the other said stands.
  /**
   * @param {Conn} conn
   * @param {UpstreamMessage} msg
   */
  #upstream(conn, msg) {
    if (!msg.down) { this.#up(conn, msg.owner); return; }
    /** @type {Map<Conn, string>} */
    const said = this.down.get(msg.owner) ?? new Map();
    this.down.set(msg.owner, said.set(conn, msg.down.why));
    this.#reach(msg.owner);
  }

  // What `conn` said of an owner ends: its hub reaches the owner again, or the connection closed.
  /**
   * @param {Conn} conn
   * @param {string} owner
   */
  #up(conn, owner) {
    const said = this.down.get(owner);
    if (!said?.delete(conn)) return;
    if (said.size === 0) this.down.delete(owner);
    this.#reach(owner);
  }

  /** @param {string} owner */
  #reach(owner) {
    transaction(() => {
      for (const m of this.meta.values()) if (m.owner === owner) this.#mark(m);
    });
  }

  // Writes `unreachable` on a doc from what the hub said of its owner, only when it differs. When
  // two connections said it, the doc shows the reason of the one that said it last.
  /** @param {Meta} m */
  #mark(m) {
    const why = [...this.down.get(m.owner)?.values() ?? []].at(-1);
    const held = world.withoutRecording(() => m.doc.unreachable);
    if (why === undefined ? held === null : held?.why === why) return;
    this.store.set_facts(m.doc, { unreachable: why === undefined ? null : { why } });
  }

  /** @param {Conn} conn */
  #closed(conn) {
    if (conn.closed) return;
    conn.closed = true;
    // What this connection's hub said of an owner ends with it: the next hub says it again.
    for (const owner of [...this.down.keys()]) this.#up(conn, owner);
    clearTimeout(conn.watch);
    clearTimeout(conn.ack);
    clearTimeout(conn.hello);
    this.conns.splice(this.conns.indexOf(conn), 1);
    if (conn === this.current) this.current = null;
    const resend = [];
    for (const [id, entry] of [...this.open]) {
      if (entry.conn !== conn) continue;
      this.open.delete(id);
      // Rule 14: everything is sent again, an action under its req, so it runs once; `#dispatch`
      // ends a sub nobody holds any more.
      this.resent.push(id);
      entry.conn = null;
      resend.push(entry);
    }
    // Unused cached subscriptions are dropped when their connection closes so reconnects resume
    // only actively observed docs.
    this.#drop_idle();
    const owed = []; // the ids this close leaves to be asked for again, of which `#unfed` takes those held and on no wire
    // What this connection fed: the docs it subscribed, and those of the subs it did not answer,
    // whose data may have come before the `ready`.
    const fed = new Set(conn.subs);
    for (const entry of resend) if (Link.#REQUESTS[entry.msg.type].subscribes) fed.add(id_of(entry.doc));
    transaction(() => {
      for (const id of fed) {
        const m = this.meta.get(id);
        if (!m || this.#live_has('subs', id)) continue;
        if (m.sub) {
          // A sub open on another connection is the doc's resume. One sent again from here, or
          // waiting, leaves a doc that reads live unconfirmed, and its grace running,
          // so that a pushed doc's sub is still sent.
          if (m.sub.conn || !m.doc.live || m.doc.gone) continue;
          m.resync = true;
        } else if (this.wants.get(id)) { m.resync = !m.doc.gone; owed.push(id); } // a gone doc is owed no resume (rule 14)
        else {
          // Nothing feeds the doc and no resume is owed: the store writes it released.
          this.#end_grace(m);
          this.store.released(m.doc);
          continue;
        }
        // `handover`: the hub said `offline` before this close, so the next one is expected and
        // the doc holds its shown state for the one delay (`UPDATING_AFTER_MS` in gad/doc.mjs). The facts and
        // the gate change now either way.
        // A doc no hold wants, its sub waiting to go out again, is marked only while the handover is
        // on: `#end_handover` does not run again.
        this.#unconfirm(m.doc, { handover: conn.offline && Boolean(this.wants.get(id) || this.handover) });
      }
    });
    conn.subs.clear();
    // Rule 8: a request the hub kept, of a doc it had not or that went `gone`, ends with this
    // connection too. It is asked for again unless another connection's hub keeps one.
    for (const id of conn.asked) if (!this.#live_has('asked', id)) owed.push(id);
    // A connection welcomed before this close resumed only what was owed then, so the docs this
    // close leaves owed are resumed on it now, in one order with the subs sent again. With no
    // welcomed connection the requests wait, and the next welcome resumes the docs.
    const rest = this.current?.welcomed && !this.stopped ? this.#send_subs(resend, this.#unfed(owed)) : resend;
    for (const entry of rest) this.#dispatch(entry);
    // A connection still opening here is the one an `offline` asked for. `net.link` stays `up` until
    // it is welcomed or fails: a hub upgrade shows the page no disconnect, though the old connection
    // closes first.
    if (!this.current) {
      if (!this.conns.some((c) => c.welcomed)) this.#net('down');
      // During a handover the host is told why no hub answers: one said it was stopping. A stopped link
      // is down too, and `#reconnect` does nothing on it.
      this.#reconnect(this.handover ? OFFLINE : undefined);
    }
  }

  // The heartbeat a page can see: while requests are open, a connection that
  // delivers no message for `silence_ms` is closed as dead, and rule 14 sends
  // its open ids again. Every message starts the wait anew (`#receive`), a
  // send does not, and a hub says
  // `working` for each request it has not answered yet (rule 18), so a slow
  // request keeps its connection and only a silent one loses it. The wait is
  // the connection's: no request has a clock of its own.
  /** @param {Conn} conn */
  #watch(conn) {
    if (conn.closed || !this.#has_open(conn)) {
      clearTimeout(conn.watch);
      conn.watch = null;
      return;
    }
    if (conn.watch !== null) return;
    conn.watch = setTimeout(() => {
      if (conn.closed || !this.#has_open(conn)) return;
      this.#drop(conn, 'silent');
    }, this.silence_ms);
  }

  // Closes a connection taken for dead, without waiting for its transport to say so.
  /**
   * @param {Conn} conn
   * @param {string} reason
   */
  #drop(conn, reason) {
    try { conn.t?.close(4000, reason); } catch { /* already gone */ }
    this.#closed(conn);
  }

  // The connection that takes work now, or null.
  #ready() {
    const conn = this.current;
    return !this.stopped && conn && conn.welcomed && !conn.offline && !conn.closed ? conn : null;
  }

  // Whether a request sent on `conn` is still open.
  /** @param {Conn} conn */
  #has_open(conn) {
    for (const entry of this.open.values()) if (entry.conn === conn) return true;
    return false;
  }

  // Rule 9: an ack measures the round trip; a method not acked within
  // max(ack_min_ms, 2 × that) shows a half-open connection, closed as dead so
  // rule 14 sends its open ids again. A link slower than that wait never gets
  // an ack in time to measure, so each such close doubles the wait for the next
  // connection, up to the silence limit, until an ack arrives.
  /**
   * @param {Conn} conn
   * @param {number} id
   */
  #acked(conn, id) {
    const entry = this.open.get(id);
    if (!entry || entry.conn !== conn || entry.acked !== false) return;
    entry.acked = true;
    this.ack_wait = this.ack_min_ms;
    const rtt = now() - entry.sent;
    this.srtt = this.srtt === null ? rtt : 0.875 * this.srtt + 0.125 * rtt;
    this.#ack_watch(conn);
  }

  /** @param {Conn} conn */
  #ack_watch(conn) {
    clearTimeout(conn.ack);
    conn.ack = null;
    if (conn.closed) return;
    let oldest = null;
    for (const entry of this.open.values()) {
      if (entry.conn === conn && entry.acked === false && (!oldest || entry.sent < oldest.sent)) oldest = entry;
    }
    if (!oldest) return;
    const wait = Math.max(this.ack_wait, 2 * (this.srtt ?? 0));
    conn.ack = setTimeout(() => {
      if (conn.closed || oldest.acked !== false || oldest.conn !== conn) return this.#ack_watch(conn);
      this.ack_wait = Math.min(2 * wait, this.silence_ms);
      this.#drop(conn, 'no ack');
    }, Math.max(0, oldest.sent + wait - now()));
  }

  // ── requests ─────────────────────────────────────────────────────────

  /**
   * @param {Request} msg
   * @param {Doc} doc
   * @param {{resolve?: Entry['resolve'], reject?: Entry['reject'], standing?: Standing}} [settle]
   * @returns {Entry}
   */
  #request(msg, doc, { resolve = () => {}, reject = () => {}, standing } = {}) {
    /** @type {Entry} */
    const entry = { msg, doc, resolve, reject, conn: null, tries: 0, standing };
    Link.#REQUESTS[msg.type].created?.(this, entry);
    this.#dispatch(entry);
    return entry;
  }

  /** @param {Entry} entry a `sub` */
  #sub_created(entry) {
    this.#meta(entry.doc).sub = entry;
    this.deferred.delete(id_of(entry.doc));
  }

  // Whether a later `flux` or `unflux` call replaced this one: sent again, it would undo the later one.
  /** @param {Entry} entry a `flux` or an `unflux` */
  #superseded(entry) {
    return entry.nth !== this.flux_calls.get(flux_key(entry.doc, /** @type {string} */ (entry.msg.field)));
  }

  // Whether a sub of the doc is still to be sent: a hold asks for the doc, or it was pushed and waits
  // out its grace.
  /** @param {Doc} doc */
  #sub_wanted(doc) {
    return this.#holds(id_of(doc)) > 0 || this.#meta(doc).grace !== null;
  }

  // A sub of a doc no hold asks for and the hub did not push is ended here, unsent: its hold
  // ended while it was open on a connection that died, or waited to be tried again, and its
  // unsub may already be out. Sent now, it would subscribe a doc nobody reads.
  /** @param {Entry} entry */
  #sub_unsent(entry) {
    if (this.#sub_wanted(entry.doc)) return false;
    const id = id_of(entry.doc);
    const m = this.#meta(entry.doc);
    if (m.sub === entry) m.sub = null;
    // While a connection still subscribes the doc, the answer to its unsub writes the release.
    if (!this.#live_has('subs', id)) this.store.released(entry.doc);
    this.#end_resume(m);
    return true;
  }

  /** @param {Entry} entry */
  #dispatch(entry) {
    const kind = Link.#REQUESTS[entry.msg.type];
    if (kind.unsent?.(this, entry)) return;
    const conn = this.#ready();
    if (!conn) { this.backlog.push(entry); return; }
    const id = ++this.ids;
    entry.conn = conn;
    this.open.set(id, entry);
    kind.prepare?.(this, conn, entry);
    try {
      this.#write(conn, { ...entry.msg, id });
    } catch (error) {
      // A value of the caller's that the transport cannot write (a BigInt, a cycle): left open, it
      // would be sent again on every new connection and throw there.
      if (!kind.unsendable) throw error;
      this.open.delete(id);
      entry.conn = null;
      kind.unsendable(this, entry);
      entry.reject({ class: 'internal', why: String(error) });
      return;
    }
    this.#watch(conn);
    kind.sent?.(this, conn, id, entry);
  }

  // A resume carries the version held now, which may have moved since it was asked.
  /**
   * @param {Conn} conn
   * @param {Entry} entry
   */
  #sub_prepare(conn, entry) {
    const { doc } = entry;
    const id = id_of(doc);
    const push_members = this.#push_members(id);
    // On a mode change the hub can confirm this version and send just the newly wanted members.
    const version = doc.data !== undefined && !doc.gone ? doc.version : null;
    const { type, kind, key } = entry.msg;
    entry.msg = version ? { type, kind, key, version: { ver_base: version.ver_base, ver_g: version.ver_g } } : { type, kind, key };
    if (push_members) conn.refs_only.delete(id);
    else { entry.msg.push_members = false; conn.refs_only.add(id); }
    // Rule 19: the offset held of the doc's stream goes with the version, so the hub sends only what follows it.
    // `mark` keeps where the stream stood then: the answer starts there, whatever arrives meanwhile.
    entry.mark = version && doc.stream ? { stream: doc.stream.id, end: doc.stream.end, count: doc.stream.items.length } : null;
    if (entry.mark) entry.msg.offset = { stream: entry.mark.stream, end: entry.mark.end };
    entry.lost = null; // what was lost before this sub went out, its answer brings
    entry.unread = false;
  }

  /**
   * @param {number} id
   * @param {Entry} entry
   */
  #sub_sent(id, entry) {
    this.store.trace?.sent(entry.doc);
    this.#mark_loading(entry.doc, () => this.open.get(id) === entry);
  }

  // A sub on the wire, or owed as a push, for a doc with no data makes it `loading` (`derive_state` in
  // gad/doc.mjs), not `initiating` until its data lands. Written on a microtask, if `still` holds then:
  // a sub can start in a draw's read path.
  /**
   * @param {Doc} doc
   * @param {() => boolean} still
   */
  #mark_loading(doc, still) {
    queueMicrotask(() => {
      if (still() && doc.data === undefined && !doc.subscribed && !doc.gone) this.store.set_facts(doc, { subscribed: true });
    });
  }

  /**
   * @param {Conn} conn
   * @param {Entry} entry
   */
  #method_sent(conn, entry) {
    entry.acked = false;
    entry.sent = now();
    if (!conn.ack) this.#ack_watch(conn);
  }

  /** @param {Presence} msg */
  #presence(msg) {
    const conn = this.#ready();
    if (conn) this.#write(conn, msg);
  }

  /**
   * @param {Conn} conn a welcomed one, so `t` is set
   * @param {(Request|Presence) & {id?: number}} msg
   */
  #write(conn, msg) {
    const { type, id, ...rest } = msg;
    /** @type {Socket} */ (conn.t).send(id === undefined ? { type, ...rest } : { type, id, ...rest });
  }

  /** @param {Doc} doc */
  #subscribe(doc) {
    this.#request({ type: 'sub', kind: doc.kind, key: doc.key }, doc);
  }

  /** @param {string} id */
  #push_members(id) {
    const thin = this.meta.get(id)?.refs_only;
    return !thin || thin !== this.wants.get(id);
  }

  // A doc may be subscribed, have a standing request after not_found/gone, or still be
  // owed as another request's eager push. Its own open sub reconciles when answered.
  /** @param {Doc} doc */
  #update_member_delivery(doc) {
    const id = id_of(doc);
    const conn = this.#ready();
    if (!conn || !this.wants.has(id) || this.#meta(doc).sub) return;
    const refs_only = !this.#push_members(id);
    if (conn.refs_only.has(id) === refs_only) return;
    if (conn.subs.has(id) || conn.asked.has(id) || (refs_only && this.#owed(id))) this.#subscribe(doc);
  }

  // A request refused `transient` is sent again when the host's `wait` says: after its time, or at `wake`.
  /**
   * @param {Entry} entry
   * @param {ErrorInfo} [error]
   */
  #retry(entry, error) {
    entry.tries++;
    entry.conn = null;
    Link.#REQUESTS[entry.msg.type].retried?.(this, entry);
    const ms = this.wait({ what: 'request', attempt: entry.tries, error });
    const again = () => { this.#unwait(entry); this.#dispatch(entry); };
    this.waiting.set(entry, typeof ms === 'number' ? setTimeout(again, ms) : null);
  }

  // Takes a refused request out of those that wait to be tried again: whether it was one.
  /** @param {Entry} entry */
  #unwait(entry) {
    clearTimeout(this.waiting.get(entry) ?? undefined);
    return this.waiting.delete(entry);
  }

  /**
   * A `sub` that was refused `transient` is to be tried again.
   * @param {Entry} entry
   */
  #sub_retried(entry) {
    const { doc } = entry;
    this.#meta(doc).sub = entry;
    // The connection that fed a live doc may have closed while this sub was open, leaving the
    // doc to it: with the sub refused, no connection feeds the doc until it is sent again.
    if (doc.live && !doc.gone && !this.conns.some((c) => c.subs.has(id_of(doc)))) {
      this.#meta(doc).resync = true;
      this.#unconfirm(doc);
    }
  }

  // Rule 13: a request that reached a stopping hub was not run; send it again.
  /** @param {ErrorInfo|undefined} error */
  #refused_offline(error) {
    return retryable(error) && error?.why === 'offline';
  }

  // Whether a `method`, `flux` or `unflux` answer was a refusal, which this settles or tries again.
  /**
   * @param {Entry} entry
   * @param {Answer} msg
   */
  #failed(entry, msg) {
    const { error } = /** @type {ResultAnswer} */ (msg);
    if (!error) return false;
    if (this.#refused_offline(error)) this.#retry(entry, error);
    else entry.reject(error);
    return true;
  }

  /**
   * @param {Entry} entry
   * @param {Answer} msg
   */
  #method_answer(entry, msg) {
    if (this.#failed(entry, msg)) return;
    const { result, versions = [] } = /** @type {ResultAnswer} */ (msg);
    entry.resolve({ result, versions });
  }

  /**
   * @param {Conn} conn
   * @param {Entry} entry
   * @param {Answer} msg
   */
  #sub_answer(conn, entry, msg) {
    const { doc } = entry;
    const m = this.#meta(doc);
    if (m.sub === entry) m.sub = null;
    if (msg.type === 'nosub') {
      if (this.#refused_offline(msg.error) || (retryable(msg.error) && entry.tries < RETRIES && this.wants.get(id_of(doc)))) {
        // A sub whose last hold ended while it was open ends here, as `unsub` ends one that waits:
        // the host may never wake it.
        if (!this.#sub_unsent(entry)) this.#retry(entry, msg.error);
        this.#send_subs([], this.#unfed(this.#no_longer_owed()));
        return;
      }
      // What a hold read of the doc's names while its sub was open was left to that sub, and is asked for
      // now. No other named doc is: one refused itself would be asked again, and two that name each other
      // without end (rule 8).
      this.#send_subs([], this.#unfed(this.#no_longer_owed()));
      this.#end_resume(m);
      const not_found = msg.error.class === 'not_found';
      // The hub keeps a `sub` it answered `not_found` until the `unsub` (wire rule 8).
      if (not_found) {
        conn.asked.add(id_of(doc));
        this.#update_member_delivery(doc);
      }
      // A doc that went `gone` stays deleted when its source answers that it has none: that
      // says what `gone` said, and `not_found` would draw the doc as missing.
      if (doc.gone && not_found) return;
      let { class: error_class } = msg.error;
      if (!ERROR_CLASSES.includes(error_class)) {
        console.error('gad link: %s refused with an unknown error class:', id_of(doc), msg.error);
        error_class = 'internal';
      }
      const facts = { error: { class: error_class, why: msg.error.why }, live: false };
      // Rule 8: the hub drops a request refused other than `not_found`, so the doc is subscribed only if something else feeds it.
      if (!not_found && !this.#on_wire(id_of(doc))) facts.subscribed = false;
      this.store.set_facts(doc, facts);
      // The refusal confirms removal under the answering actor's scope.
      if (not_found || error_class === 'denied') this.on_doc(doc, conn.actor);
      return;
    }
    const ready = /** @type {ReadyAnswer} */ (msg); // a `sub` is answered `nosub` or `ready`
    // A draining hub can echo the exact version held or answer with a tx we dropped (rules 4 and 13).
    // A versioned ready can only confirm a doc we hold under the owner's current run (rule 5).
    const current = m.owner === null ? undefined : this.owners.get(m.owner);
    const missing = ready.version && (!doc.version || (current !== undefined && doc.version.ver_base !== current));
    // An unchanged answer must also match both the request and the complete doc held (rules 7 and 19).
    const mismatch = ready.unchanged && (!same(ready.version, entry.msg.version) || !same(doc.version, entry.msg.version) || doc.stream?.more);
    if (missing || mismatch) {
      m.resync = true;
      this.#subscribe(doc);
      // With no hold left that sub is ended unsent, and what was left to this one is asked for here.
      this.#send_subs([], this.#unfed(this.#no_longer_owed()));
      return;
    }
    // Rules 3 and 19: a `tx` lost after the one that answered this sub is not in the answer, so the
    // doc is resumed once more. It shows as a change the doc never reached, or, a part of its
    // stream being lost, as a stream that still says `more` at the `ready`.
    const behind = (!!entry.lost && !this.#reached({ held: doc.version, wanted: entry.lost })) || (!!ready.version && !doc.gone && doc.stream?.more === true);
    transaction(() => {
      m.resync = behind;
      // `unchanged` confirms the owner still runs under the version held.
      if (ready.unchanged && m.owner !== null) this.#learn_run({ owner: m.owner, ver_base: doc.version.ver_base });
      // A doc held gone whose source cannot read it stays gone, and the hub subscribes it (rule 5).
      if (!doc.gone || entry.unread) conn.subs.add(id_of(doc));
      conn.asked.add(id_of(doc));
      // A `cached` doc stays unconfirmed, and not `live`, unless this `ready` confirms it.
      const confirmed = !!ready.version && !behind;
      // A doc held gone that its source cannot read is subscribed all the same (rule 5).
      const facts = { subscribed: conn.subs.has(id_of(doc)) || this.#live_has('subs', id_of(doc)), live: !doc.gone && !behind && (confirmed || !doc.cached) };
      // A `ready` with no version confirms no data: the doc is gone, or its source cannot read it.
      if (confirmed) facts.cached = false;
      // `unchanged` brings no field, so it says the doc has no `not_live`, unless one arrived while this sub was open (rule 7).
      if (ready.unchanged && !entry.unread) facts.not_live = null;
      if (source_error(doc)) facts.error = null;
      this.store.set_facts(doc, facts);
    });
    this.store.recheck(doc);
    if (ready.unchanged) this.store.trace?.data_arrived(doc);
    this.#report_doc(m, conn);
    if (behind) this.#subscribe(doc);
    this.#update_member_delivery(doc);
    // A named doc that a hold wants and that is on no connection is asked for itself: the hub
    // pushed what it could before this answer (rule 6), and `unchanged` brings nothing of what
    // the doc names (rule 7). So is one no source has, refused, or unsubscribed on this connection.
    // So is one left to this sub that the doc no longer names.
    this.#send_subs([], this.#unfed([...names(doc, entry.msg.push_members !== false), ...this.#no_longer_owed()]));
  }

  /**
   * @param {Conn} conn
   * @param {Entry} entry
   */
  #unsub_answer(conn, entry) {
    const { doc } = entry;
    const id = id_of(doc);
    conn.subs.delete(id);
    conn.asked.delete(id);
    if (!this.#meta(doc).sub) conn.refs_only.delete(id);
    if (!this.#live_has('subs', id)) {
      // No working connection subscribes the doc now. The hub has released it, also when it pushed the
      // doc on this connection before it ran the unsub, as for one sent again (rule 14) behind a list.
      const m = this.#meta(doc);
      this.#end_grace(m);
      // A hold taken while this unsub was in flight sent no sub, the doc being subscribed still.
      // With no hold, a change that came meanwhile wrote the doc live, and nothing feeds it now. A
      // push that crossed the unsub opened a trace entry that no `unsub` of a hold is left to end.
      if (!m.sub) {
        if (this.wants.get(id)) this.#subscribe(doc);
        else this.store.released(doc);
      }
    }
    entry.resolve();
  }

  // Whether `id` is subscribed on, or has a sub owed to, a connection that still takes work.
  /** @param {string} id */
  #on_wire(id) {
    return !!this.meta.get(id)?.sub || this.#live_has('subs', id);
  }

  // Whether a sub open on the current working connection names `id`: the hub owes it as a push.
  /** @param {string} id */
  #owed(id) {
    const conn = this.#ready();
    if (!conn) return false;
    for (const entry of this.open.values()) {
      if (entry.conn === conn && Link.#REQUESTS[entry.msg.type].subscribes && id_of(entry.doc) !== id && named_ids(entry.doc, entry.msg.push_members !== false).has(id)) return true;
    }
    return false;
  }

  // Whether a working connection has `id` in `set`: in `subs` it subscribes the doc; in `asked`
  // its hub keeps this tab's own `sub`, answered and not unsubscribed since.
  /**
   * @param {'subs'|'asked'} set
   * @param {string} id
   */
  #live_has(set, id) {
    return this.conns.some((c) => !c.closed && !c.offline && c[set].has(id));
  }

  // Takes out of `deferred` the docs no open sub names any more: nothing owes them as a push.
  /** @returns {string[]} */
  #no_longer_owed() {
    const ids = [...this.deferred].filter((id) => !this.#owed(id));
    for (const id of ids) this.deferred.delete(id);
    return ids;
  }

  // The docs among `ids` that a store hold wants and that are not on the wire.
  /**
   * @param {Iterable<string>} ids
   * @returns {Doc[]}
   */
  #unfed(ids) {
    const docs = [];
    // A wanted id has its record: `sub` makes it with the first hold.
    for (const id of ids) if (this.wants.get(id) && !this.#on_wire(id)) docs.push(/** @type {Meta} */ (this.meta.get(id)).doc);
    return docs;
  }

  /**
   * @param {Doc} doc
   * @returns {Meta}
   */
  #meta(doc) {
    const id = id_of(doc);
    let m = this.meta.get(id);
    if (!m) this.meta.set(id, m = { doc, actor: null, owner: null, by: null, resync: false, sub: null, grace: null, refs_only: 0 });
    return m;
  }

  // An answer or a facts-only change cannot change where the held contents came from.
  /** @param {Meta} m @param {Conn} conn */
  #report_doc(m, conn) {
    this.on_doc(m.doc, m.actor === conn.actor ? conn.actor : null);
  }

  // ── transactions ─────────────────────────────────────────────────────

  // One `tx` is one engine transaction: no reader sees part of it. It runs from
  // the transport's message event, never inside a repeater.
  /**
   * @param {Conn} conn
   * @param {TxMessage} tx
   */
  #tx(conn, tx) {
    // Rule 13 lets an old connection finish requests after the successor has delivered a new run.
    // Drop the entire old tx before it can unconfirm the successor's docs or confirm one of its own.
    const previous = this.owners.get(tx.owner);
    if (previous !== tx.ver_base && this.retired.get(tx.owner)?.has(tx.ver_base)) return;
    transaction(() => {
      if (previous !== tx.ver_base) {
        // Rule 4: the owner started again; what it has not sent again is unconfirmed. Its first tx here
        // may show that too: an `unchanged` can have confirmed docs under its earlier run.
        const retired = this.retired.get(tx.owner) ?? new Set();
        if (previous !== undefined) retired.add(previous);
        for (const m of this.meta.values()) {
          if (m.owner === tx.owner && m.doc.version?.ver_base !== tx.ver_base) {
            if (m.doc.version) retired.add(m.doc.version.ver_base);
            this.store.set_facts(m.doc, { cached: true });
          }
        }
        this.retired.set(tx.owner, retired);
        this.owners.set(tx.owner, tx.ver_base);
      }
      this.#learn_run(tx);
      for (const ch of tx.changes) this.#change(conn, tx, ch);
    });
  }

  /**
   * @param {Conn} conn
   * @param {TxMessage} tx
   * @param {Change} ch
   */
  #change(conn, tx, ch) {
    let doc;
    try {
      if (conn.dropped.has(id_of(ch))) return;
      doc = this.store.peek(ch.kind, ch.key);
    } catch { this.skipped++; return; }
    const id = id_of(doc);
    const m = this.#meta(doc);
    if (ch.pushed && !ch.gone) {
      conn.subs.add(id);
      // The source holds it from here, whatever rule 2 makes of the body.
      if (!doc.subscribed) this.store.set_facts(doc, { subscribed: true });
      this.store.trace?.pushed(doc);
      // A sub open on this connection answers for the push. One open on another connection says
      // nothing of it, so the pushed doc gets its grace.
      if (!this.wants.get(id) && m.sub?.conn !== conn) this.#grace(doc);
    }
    const held = doc.version;
    const same_run = held && held.ver_base === tx.ver_base;
    // A notice below the held version cannot keep an outage alive through an unchanged resume.
    if (m.sub?.conn === conn && (ch.gone || ch.not_live) && !(same_run && tx.ver_g < held.ver_g)) {
      m.sub.unread = !ch.gone;
    }
    // Rule 19: an append is decided by its offset, not by rule 2. It continues the stream the doc
    // holds, at the held `end` of the same stream, or repeats what the doc already holds, or neither.
    const a = ch.append;
    const s = doc.stream;
    // The answer to a resume starts at the offset the resume carried. What the doc took of the
    // stream since then the answer brings again, so the doc goes back to that offset and adds from it.
    const mark = a && 'data' in ch && s !== null && m.sub?.conn === conn ? m.sub.mark : null;
    const rewinds = !!mark && mark.stream === a.stream && s.id === a.stream && mark.end === a.at && a.at < s.end;
    const append = () => {
      if (!rewinds) return { append: a };
      m.sub.mark = null;
      return { append: a, rewind: mark.count };
    };
    const continues = rewinds || (!!a && s !== null && s.id === a.stream && a.at === s.end);
    const repeats = !!a && s !== null && s.id === a.stream && a.end <= s.end && !continues;
    const append_only = () => {
      if (m.actor !== conn.actor) m.actor = null;
      // `by` says who appended these items, so it is taken with them though rule 2 drops the rest. It carries the
      // `tx` version as `answer_version`, which leaves the held version, so an action answered with it acknowledges
      // the items (collection), unless the append says they are `earlier` than the version.
      const by = 'by' in ch ? { by: ch.by, answer_version: { ver_base: tx.ver_base, ver_g: tx.ver_g } } : {};
      if ('by' in ch) m.by = ch.by;
      this.store.apply(doc, { ...append(), ...by });
      this.#report_doc(m, conn);
    };
    const bodyless = !('data' in ch) && !('patch' in ch) && !ch.gone;
    if (same_run && tx.ver_g <= held.ver_g) {
      // A source that cannot read the doc commits nothing, so it says so at the version held too.
      if (tx.ver_g === held.ver_g && bodyless && ch.not_live) this.#unreadable(doc, m, tx.owner, ch.not_live);
      // Another tab can start or end the same edit without a new owner version.
      if (tx.ver_g === held.ver_g && !conn.offline && !doc.cached && !m.resync &&
          'flux' in ch && Object.keys(ch).length === 3) {
        this.store.set_facts(doc, { flux: ch.flux ?? EMPTY });
        this.#report_doc(m, conn);
        return;
      }
      // A pushed doc sent whole at exactly the version held confirms a cached one (rule 15).
      if (ch.pushed && 'data' in ch && tx.ver_g === held.ver_g && doc.cached) {
        m.resync = false;
        this.store.set_facts(doc, { cached: false, live: !conn.closed });
        this.#report_doc(m, conn);
      }
      // A whole doc at exactly the version held changes no data, and still says whether its source
      // is reading it again, the answer to a resume the hub could not call `unchanged` for that reason,
      // and its `not_live`, which undoes one said at this version while the source could not read it.
      if ('data' in ch && tx.ver_g === held.ver_g) {
        const facts = { deriving: ch.deriving === true, ...('not_live' in ch ? { not_live: ch.not_live } : {}) };
        const differs = doc.deriving !== facts.deriving ||
          ('not_live' in ch && doc.not_live?.why !== ch.not_live?.why);
        if (differs) {
          this.store.set_facts(doc, facts);
          this.#report_doc(m, conn);
        }
      }
      // Rule 8: a gone said once more ends the subscription on the connection it came on.
      if (ch.gone && doc.gone && tx.ver_g === held.ver_g) conn.subs.delete(id);
      // The parts of one transfer share a ver_g (rule 20): one that continues is added all the same.
      if (continues) append_only();
      return;
    }
    // Rule 2: a change with no body names no version it builds on, so it applies only to a doc held
    // current. One held at no version, cached, or owed a resume keeps its version, which the doc whole
    // moves on: else the answer at that version would be dropped and stale data confirmed as current.
    // Only an append that continues its stream is added (rule 19), and a `not_live` that is set, which
    // says of the source that it cannot read the doc and names no version either.
    // So does a change of the data that is not whole, to a doc owed a resume: what was lost may be
    // members or fields it does not carry, and the answer at its version would be dropped.
    // A source may never name a collection's members, so a whole doc carries them only once the tab holds some.
    const partial = 'data' in ch && !(DOC_FIELDS.every((f) => f in ch) && (!doc.takes_members || doc.members === undefined || 'members' in ch));
    if ((bodyless && (!held || doc.cached || m.resync)) || (partial && held && m.resync)) {
      if (ch.not_live) this.#unreadable(doc, m, tx.owner, ch.not_live);
      if (continues) append_only();
      return;
    }
    // An append that neither continues nor repeats, outside a whole doc: one was lost, or the stream
    // started over. Nothing of it is applied, so no held item changes; the doc is resumed from its offset.
    if (a && !('data' in ch) && !continues && !repeats) { this.#resync(doc, tx); return; }
    const version = { ver_base: tx.ver_base, ver_g: tx.ver_g };
    const change = { version };
    if ('patch' in ch) {
      // Rule 3: a patch on a base the tab does not hold means a lost tx; resume. A whole doc is
      // always enough: `patch` is an optimisation, to remove if it ever complicates things.
      if (!held || held.ver_base !== tx.ver_base || held.ver_g !== ch.base) { this.#resync(doc, tx); return; }
      change.patch = ch.patch;
    } else if ('data' in ch) {
      change.data = ch.data;
      m.resync = false;
      // A whole doc carries its stream: one that does not continue the held stream replaces it, and none clears it.
      if (a) Object.assign(change, append()); else change.stream = null;
    } else if (ch.gone) {
      change.gone = true;
      m.resync = false;
      this.#end_grace(m);
      conn.subs.delete(id);
      if (!this.wants.get(id)) this.store.trace?.released(doc);
    } else if (continues) Object.assign(change, append());
    if ('members' in ch) change.members = ch.members ?? [];
    if ('by' in ch) { change.by = ch.by; m.by = ch.by; }
    // A replacement can establish provenance. A partial write may keep data, members,
    // or stream items from an earlier connection, so both actors must agree.
    const keeps_members = doc.members !== undefined && !('members' in ch);
    const keeps_items = rewinds ? mark.count > 0 : continues && !!s?.items.length;
    if (ch.gone || ('data' in ch && !keeps_members && !keeps_items)) m.actor = conn.actor;
    else if (m.actor !== conn.actor || doc.gone) m.actor = null;
    m.owner = tx.owner;
    this.#mark(m);
    // Deriving is no kept field: the doc is deriving while its last change said so.
    const facts = { cached: false, deriving: ch.deriving === true };
    if (!ch.gone) facts.live = !conn.closed;
    // Rule 8: the hub keeps no subscription of a gone doc that no `sub` of this tab asked for.
    else if (!this.wants.get(id) && !m.sub && !this.#live_has('asked', id)) facts.subscribed = false;
    // A field changes only when the change carries it, and null clears it. A hub sends all four with a whole doc.
    const none = { flux: EMPTY, viewers: NO_VIEWERS };
    for (const f of DOC_FIELDS) if (f in ch) facts[f] = ch[f] ?? none[f] ?? null;
    // Tentative is no kept field: the doc is tentative while the last whole doc said so, and one without the mark is stored.
    if ('data' in ch) facts.tentative = ch.tentative === true;
    else if (ch.gone) facts.tentative = false;
    this.store.set_facts(doc, facts);
    this.store.apply(doc, change);
    // Rule 8: the hub keeps only the tab's own `sub` of a gone doc. A doc it pushed has none, so one a
    // hold wants is asked for, after the `gone` is applied so that it carries no version.
    if (ch.gone && this.wants.get(id) && !m.sub && !this.#live_has('asked', id)) this.#subscribe(doc);
    this.#report_doc(m, conn);
  }

  // The source says it cannot read the doc. Nothing else of it changes, its version included.
  /**
   * @param {Doc} doc
   * @param {Meta} m
   * @param {string} owner
   * @param {{why?: string}} not_live
   */
  #unreadable(doc, m, owner, not_live) {
    m.owner = owner;
    this.#mark(m);
    // Nothing is on its way, so a handover ends here.
    this.store.set_facts(doc, { not_live, handover: false });
  }

  // A change of `tx` could not be applied: one before it was lost. An open sub of the doc may have been
  // answered already, so it keeps the version missed, and its `ready` resumes the doc if that is missing still.
  /**
   * @param {Doc} doc
   * @param {TxMessage} tx
   */
  #resync(doc, tx) {
    const m = this.#meta(doc);
    m.resync = true;
    // The doc missed a change: its confirmation is lost until the resume is answered.
    if (!doc.gone) this.#unconfirm(doc);
    if (m.sub) m.sub.lost = { owner: tx.owner, ver_base: tx.ver_base, ver_g: tx.ver_g };
    else this.#subscribe(doc);
  }

  // A pushed doc no reader asked for is released after its grace.
  /** @param {Doc} doc */
  #grace(doc) {
    const m = this.#meta(doc);
    if (m.grace !== null) return;
    m.grace = setTimeout(() => {
      m.grace = null;
      if (this.wants.get(id_of(doc))) return;
      this.unsub(doc);
      // Released as the `unsub` is said, as an eviction is (`Store.#evict`): the hub runs whatever
      // this tab sends later after it.
      this.store.released(doc);
    }, this.push_grace_ms);
    m.grace.unref?.();
  }

  // The doc no longer waits as a pushed one: a hold took it, it is released or gone, or no
  // connection feeds it.
  /** @param {Meta} m */
  #end_grace(m) {
    clearTimeout(m.grace);
    m.grace = null;
  }

  // Drops idle cached subscriptions that no live connection feeds so reconnects and handovers do
  // not resume unused docs or send spurious unsubs for unsent backlog subs. A doc another hold wants
  // too, as a collection view's, loses only the store's idle hold: its sub and its resume stay owed.
  #drop_idle() {
    if (!this.store.idle.size) return;
    for (const doc of [...this.store.idle.keys()]) {
      const id = id_of(doc);
      if (this.#live_has('subs', id)) continue;
      const m = this.meta.get(id);
      if (m && this.#holds(id) <= 1) {
        if (m.sub && (!m.sub.conn || m.sub.conn.offline)) {
          const i = this.backlog.indexOf(m.sub);
          if (i !== -1) this.backlog.splice(i, 1);
          this.#unwait(m.sub);
          m.sub = null;
        }
        // An offline connection still answers its open ids (wire rule 13): forget the doc's subs
        // there, so no answer is applied to the evicted doc.
        for (const [n, e] of this.open) {
          if (e.doc === doc && e.conn?.offline && Link.#REQUESTS[e.msg.type].subscribes) this.open.delete(n);
        }
        this.#end_resume(m);
      }
      for (const c of this.conns) if (c.offline) c.dropped.add(id);
      this.store.evict(doc);
    }
  }

  // The facts of a doc whose connection no longer feeds it and whose resume is to come: its data
  // stays, unconfirmed. What the source was deriving no connection will say.
  /**
   * @param {Doc} doc
   * @param {{handover?: boolean}} [options]
   */
  #unconfirm(doc, { handover = false } = {}) {
    const held = doc.data === undefined ? {} : { cached: true, handover };
    this.store.set_facts(doc, { live: false, deriving: false, ...held });
  }
}

// The ids a doc names, as a set kept while its members and data stay the same objects.
/** @type {WeakMap<Doc, {members: readonly Ref[]|null|undefined, data: unknown, ids: Set<string>}>} */
const NAMED = new WeakMap();
// Read apart from any recording: `sub` runs in a draw's read path.
/**
 * @param {Doc} doc
 * @param {boolean} push_members
 * @returns {Set<string>}
 */
function named_ids(doc, push_members) {
  return world.withoutRecording(() => {
    const members = push_members ? doc.members : null;
    const data = doc.data;
    let n = NAMED.get(doc);
    if (!n || n.members !== members || n.data !== data) NAMED.set(doc, n = { members, data, ids: new Set(names(doc, push_members)) });
    return n.ids;
  });
}

// The ids a doc names: its members, then the referents of its pushed relations.
/**
 * @param {Doc} doc
 * @param {boolean} [push_members]
 * @returns {Generator<string>}
 */
function* names(doc, push_members = true) {
  if (push_members) for (const member of doc.members ?? []) yield id_of(member);
  yield* pushed_referent_ids({ relations: relations_of(doc.constructor), data: doc.data });
}
