// The hub's end of the source hop (protocol/source.md): a source in another
// process, as the hub reads it. A `RemoteSource` has the surface `Hub` uses of
// an in-memory `Source` (gad/hub.mjs), and its `docs` are what that owner sent,
// so the hub answers a second reader from them and cuts each `tx` per
// connection exactly as it does for a source in its own process. Toward the
// source the hub plays the tab's part: one `sub` per doc whatever the number of
// readers, a resume by version on every new connection, and each open request
// sent again. From `proto` 2 the source reads too: its own `sub`, `unsub` and
// `method` are served on a hub connection of their own, a reader's.
//
// How the two processes are connected is the consumer's: it calls
// `connect({send, close})` for each transport connection and hands over the
// lines it reads.
//
// @tt-about remote-source
import { merge_patch, parse_wire_id } from './wire.mjs';
import { DOC_FIELDS, id_of, Refusal } from './hub-common.mjs';

/** The version of protocol/source.md this hub speaks, and every one below it (source rule 1). */
export const PROTO = 2;
/** How long either side sends nothing before it says `alive` (ms; source.md, Transport). */
export const ALIVE_MS = 20_000;
/** How long a connection may deliver nothing before it is dead (ms; source.md, Transport). */
export const DEAD_MS = 60_000;
/** The most bytes of one line, its line feed included (source.md, Transport). */
export const LINE_MAX = 16 * 1024 * 1024;

/** @typedef {import('./hub.mjs').Hub} Hub */
/** @typedef {ReturnType<Hub['connect']>} HubConnection One connection to the hub: a tab's, or a reader's. */
/** @typedef {import('./hub-common.mjs').DocId} DocId */
// Branded, so that two names passed in each other's place do not type-check.
/** @typedef {string & {readonly __brand: 'kind'}} Kind */
/** @typedef {string & {readonly __brand: 'key'}} Key */
/** @typedef {string & {readonly __brand: 'actor'}} Actor */
/** @typedef {string & {readonly __brand: 'action'}} ActionName */
/** @typedef {string & {readonly __brand: 'field'}} Field */
/**
 * @typedef {'shape' | 'welcome_not_first' | 'before_welcome' | 'above_proto' | 'send_on_offline' | 'duplicate_id'
 *   | 'unknown_id' | 'wrong_answer' | 'unchanged_mismatch' | 'ready_before_data'} ViolationCode
 */
/** @typedef {import('./hub-common.mjs').Version} Version */
/** @typedef {import('./hub-common.mjs').OwnerVersion} OwnerVersion */
/** @typedef {import('./hub-common.mjs').ErrorClass} ErrorClass */
/** @typedef {import('./hub-common.mjs').DocFields} DocFields */
/** @typedef {{why: string}} Down Why something cannot be had. */
/**
 * One change of a `tx`, as protocol/wire.md has it.
 * @typedef {DocFields & {kind: Kind, key: Key, data?: unknown, patch?: unknown, base?: number,
 *   members?: {kind: Kind, key: Key}[] | null, deriving?: boolean, gone?: boolean, pushed?: boolean, by?: Actor}} Change
 */
/**
 * A change as `#tx` takes it: a list its source cleared with `null` has `members: []`.
 * @typedef {Omit<Change, 'members'> & {members?: {kind: Kind, key: Key}[]}} TakenChange
 */
/** @typedef {{type: 'tx', owner: string, ver_base: string, ver_g: number, changes: Change[]}} SourceTx */
/** @typedef {{type: 'welcome', ver_base: string, owner: string, proto: number}} Welcome */
/**
 * The answer to a request: `ready`, `nosub` or `result`.
 * @typedef {{type: 'ready' | 'nosub' | 'result', id: number, version?: Version, unchanged?: boolean,
 *   error?: {class: ErrorClass, why?: string}, result?: unknown, versions?: OwnerVersion[]}} Answer
 */
/** @typedef {{type: string, [field: string]: unknown}} SourceMessage Any line of a source: only its `type` is checked. */
/** @typedef {{type: 'sub' | 'unsub' | 'method' | 'flux' | 'unflux', [field: string]: unknown}} RequestBody */
/** @typedef {{result: unknown, versions: OwnerVersion[]}} Outcome */
/**
 * What differs between the types of request (`RemoteSource.#REQUESTS`).
 * @typedef {{answers: Answer['type'][], remade: boolean, lost: (body: RequestBody) => boolean,
 *   check?: (source: RemoteSource, e: RequestEntry, msg: Answer) => void,
 *   answered: (source: RemoteSource, e: RequestEntry, msg: Answer) => void}} RequestType
 */
/**
 * A request to the source. `id` is null until it is sent, and again once the connection it was
 * sent on closed: one with an `id` is open on `RemoteSource.conn`. A `sub` or `unsub` has `doc`,
 * and a `sub` its doc's `req`, and `carried`: whether a `tx` brought the doc, as `data` or
 * `gone`, since it was made. `unread` is the `not_live` a resume was sent with no body, and what
 * changed fields after it, taken at the `ready` unless a `tx` brought the doc first. An action or
 * flux is settled by `resolve` and `reject`.
 * @typedef {{body: RequestBody, id: number | null, doc?: DocId, req?: DocRequest, carried?: boolean, unread?: TakenChange,
 *   client?: HubConnection, resolve?: (outcome: Outcome) => void, reject?: (error: Error) => void}} RequestEntry
 */
/**
 * The one request of a doc. `promise` and its two functions stand while it is being asked for,
 * and are null once it is answered. `since` is the owner's `ver_g` when that asking began.
 * `queued` holds a new push request until its turn to go out, across connection changes.
 * @typedef {{kind: Kind, key: Key, entry: RequestEntry | null, since?: number, queued?: boolean,
 *   promise: Promise<void> | null, resolve: (() => void) | null, reject: ((error: Error) => void) | null}} DocRequest
 */
/**
 * One transport connection to the source.
 * @typedef {{send: (line: string) => void, close_fn: (how: {code: ViolationCode | 'dead' | 'closed', why: string}) => void,
 *   welcome: Welcome | null, spoken: number | null, hello_sent: boolean, offline: boolean, closed: boolean, reader: HubConnection | null,
 *   sent_at: number, got_at: number, timer: ReturnType<typeof setInterval> | null}} SourceConnection
 */
/**
 * A doc held, as `Source` holds one. `refused`: the source refused its last `sub`, so it sends no
 * change of the doc, and what is held is known at its own version only. The flag clears when
 * the doc is brought, confirmed by a versioned `ready`, or marked `unread` by a buffered answer.
 * `members` is `[]` for a list its source cleared, and undefined for a doc it never named members
 * of. `unread` marks a resume answered as unreadable.
 * `not_live_read` is then the `not_live` the data held had before that answer, `null` for none.
 * @typedef {{kind: Kind, key: Key, data: unknown, members: {kind: Kind, key: Key}[] | undefined, fields: DocFields,
 *   ver_base: string, ver_g: number, stream: null, deriving: boolean, refused?: boolean, unread?: boolean,
 *   not_live_read?: DocFields['not_live']}} HeldDoc
 */
/**
 * What one hub connection waits for: the txs held, the requests they wait on, and the docs
 * refused it meanwhile, which their relay does not ask for again.
 * @typedef {{txs: SourceTx[], owed: DocRequest[], refused: Set<DocId>}} Kept
 */

const READS = new Set(['sub', 'unsub', 'method']);
const utf8 = new TextEncoder();
// The state of a doc's request while nothing is asked for.
const idle = () => ({ entry: null, promise: null, resolve: null, reject: null });

// Let a few pushes overlap without starting a request for every member of a large list at once.
const PUSH_WINDOW = 4;
const is_not_found = (/** @type {Answer} */ msg) => msg.type === 'nosub' && msg.error?.class === 'not_found';

/**
 * A new record of the doc a change names, held at the version of its tx.
 * @param {TakenChange} ch
 * @param {SourceTx} tx
 * @param {Pick<HeldDoc, 'data' | 'members' | 'fields'>} content
 * @returns {HeldDoc}
 */
function held_doc(ch, tx, { data, members, fields }) {
  return { kind: ch.kind, key: ch.key, data, members, fields,
    ver_base: tx.ver_base, ver_g: tx.ver_g, stream: null, deriving: false };
}

/** What a source did that source.md forbids: `code` is the replayers' name for it. It ends the connection. */
export class Violation extends Error {
  /**
   * @param {ViolationCode} code
   * @param {string} why
   */
  constructor(code, why) {
    super(`${code}: ${why}`);
    this.code = code;
    this.why = why;
  }
}

/** One message as it travels: a line of JSON and its line feed. */
export function encode(msg) { return `${JSON.stringify(msg)}\n`; }

/** The message of one line, with or without its line feed. Throws a `Violation` (`shape`) for anything else.
 * @param {string} line
 * @returns {SourceMessage}
 */
export function decode(line) {
  const text = line.endsWith('\n') ? line.slice(0, -1) : line;
  if (text.includes('\n')) throw new Violation('shape', 'a line feed inside a line');
  // A character is one to three bytes of UTF-8 here, so most lines need no count.
  if (text.length >= LINE_MAX || (text.length * 3 >= LINE_MAX && utf8.encode(text).length >= LINE_MAX)) {
    throw new Violation('shape', 'a line longer than 16 MiB');
  }
  let msg;
  try { msg = JSON.parse(text); } catch { throw new Violation('shape', 'a line that is not JSON'); }
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') {
    throw new Violation('shape', 'a line that is no JSON object with a type');
  }
  return msg;
}

/**
 * Cuts a byte stream into lines. Returns `push(chunk)`, which takes a
 * `Uint8Array` as a socket delivers it and calls `on_line(text)` for each line
 * that ended in it. Throws a `Violation` (`shape`) for a line that is longer
 * than 16 MiB or is not UTF-8.
 * @param {(text: string) => void} on_line
 * @returns {(chunk: Uint8Array) => void}
 */
export function lines(on_line) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  /** @type {Uint8Array[]} */
  let held = [];
  let size = 0;
  const take = (/** @type {Uint8Array} */ part) => {
    size += part.length;
    if (size > LINE_MAX) throw new Violation('shape', 'a line longer than 16 MiB');
    held.push(part);
  };
  return (chunk) => {
    let from = 0;
    for (;;) {
      const at = chunk.indexOf(10, from);
      if (at < 0) break;
      take(chunk.subarray(from, at + 1));
      const bytes = new Uint8Array(size);
      let n = 0;
      for (const part of held) { bytes.set(part, n); n += part.length; }
      held = [];
      size = 0;
      let text;
      try { text = decoder.decode(bytes); } catch { throw new Violation('shape', 'a line that is not UTF-8'); }
      on_line(text);
      from = at + 1;
    }
    // The rest is kept as a copy: a transport may fill the same buffer again.
    if (from < chunk.length) take(new Uint8Array(chunk.subarray(from)));
  };
}

/**
 * One owner in another process, as a hub's source. The consumer says which
 * docs it serves, `kinds` or `serves(kind, key)`, and which `actor` the hub
 * serves it as when it reads (source rule 21): a hub that names none speaks
 * `proto` 1 to it, where a source only owns. `build` names the hub's code in
 * `hello`. `on_state(state)` is told `up` when a connection has its `hello`,
 * `offline` when the source says it hands over, and `down` when a connection
 * closed, for a doc of the consumer's own about the link.
 *
 * It keeps, across connections: the docs it holds (`docs`, each with the
 * version it came at), which connections read each (`wants`), the request that
 * stands for each (`reqs`), every request not yet answered (`requests`) and the
 * presence its tabs hold (`viewing`). A doc is held only while a reader wants
 * it: the last one to leave drops the doc and sends one `unsub` if its request still stands on
 * a connection that can send.
 */
export class RemoteSource {
  // What differs between the types of request: `answers`, the types of message that answer one;
  // `check`, run while it is still open, and `answered`, once it is not; `remade`: a `hello` makes it
  // anew instead of sending it again; `lost`: the close of its connection drops it once sent.
  /** @type {Readonly<Record<RequestBody['type'], RequestType>>} */
  static #REQUESTS = Object.freeze({
    sub: { answers: ['ready', 'nosub'], remade: true, lost: () => true,
      check: (source, e, msg) => source.#check_sub(e, msg), answered: (source, e, msg) => source.#sub_answered(e, msg) },
    unsub: { answers: ['ready'], remade: false, lost: () => true, answered: () => {} },
    // An action without a `req` could run twice if it were sent again.
    method: { answers: ['result'], remade: false, lost: (body) => body.req === undefined,
      answered: (source, e, msg) => source.#outcome(e, msg) },
    flux: { answers: ['result'], remade: false, lost: () => false, answered: (source, e, msg) => source.#outcome(e, msg) },
    unflux: { answers: ['result'], remade: false, lost: () => false, answered: (source, e, msg) => source.#outcome(e, msg) },
  });
  /** @type {Set<string>} holds `Answer` types, and is asked about any message type */
  static #ANSWER_TYPES = new Set(Object.values(RemoteSource.#REQUESTS).flatMap((t) => t.answers));

  // Wire rule 6: each connection waits only for member bodies it asked the hub to push.
  /** @type {Map<HubConnection, Kept>} this owner's txs held for a connection's missing members */
  #kept = new Map();
  /** @type {{client: HubConnection | undefined, answer: () => void}[]} */
  #after = [];
  /** @type {Set<DocId> | null} while kept txs are relayed: the docs refused their connection */
  #refused = null;

  /**
   * @param {{kinds?: Kind[], serves?: (kind: Kind, key: Key) => boolean, actor?: Actor | null, proto?: number,
   *   build?: string, alive_ms?: number, dead_ms?: number, on_state?: (state: 'up' | 'offline' | 'down') => void}} [options]
   */
  constructor({ kinds = [], serves, actor = null, proto = actor === null ? 1 : PROTO, build = 'dev',
    alive_ms = ALIVE_MS, dead_ms = DEAD_MS, on_state = () => {} } = {}) {
    if (!Number.isInteger(proto) || proto < 1 || proto > PROTO) throw new TypeError(`a hub speaks proto 1 to ${PROTO}`);
    if (proto >= 2 && (typeof actor !== 'string' || !actor)) throw new TypeError('a hub that speaks proto 2 names the actor it serves the source as');
    this.actor = actor;
    this.proto = proto;
    this.build = build;
    this.alive_ms = alive_ms;
    this.dead_ms = dead_ms;
    this.on_state = on_state;
    if (serves) this.serves = serves;
    this.kinds = new Set(kinds);
    // The owner and its version are the source's to say, in `welcome`.
    /** @type {string | null} */
    this.owner = null;
    /** @type {string | null} */
    this.ver_base = null;
    this.ver_g = 0; // the highest `ver_g` this owner named under `ver_base`
    /** @type {Map<DocId, HeldDoc>} by doc id */
    this.docs = new Map();
    /** @type {Set<Hub>} */
    this.hubs = new Set();
    this.reserved = new Map(); // none: a tentative doc does not cross this hop
    /** @type {Hub | null} */
    this.hub = null;
    /** @type {Map<DocId, Set<HubConnection>>} by doc id: the hub connections that read it */
    this.wants = new Map();
    /** @type {Map<DocId, DocRequest>} by doc id: the one request per doc */
    this.reqs = new Map();
    /** @type {RequestEntry[]} every request not yet answered, in the order sent or to send */
    this.requests = [];
    /** @type {Map<string, {kind: Kind, key: Key, actor: Actor, n: number}>} by actor and doc id: presence the tabs hold */
    this.viewing = new Map();
    /** @type {SourceConnection[]} the open connections, oldest first */
    this.conns = [];
    /** @type {SourceConnection | null} the one requests go out on: the last that got its `hello` */
    this.conn = null;
    /** @type {Down | null} set from a connection's close until the resumes of the next are answered (wire rule 21) */
    this.unreachable = null;
    /** @type {Set<RequestEntry>} the resumes of held docs sent with the last `hello` and not yet answered */
    this.resumes = new Set();
  }

  /** Called by the hub this source was added to. A remote source serves one hub: its ids are that hub's.
   * @param {Hub} hub
   */
  attach(hub) {
    if (this.hub && this.hub !== hub) throw new Error('a remote source serves one hub');
    this.hub = hub;
  }

  /**
   * A connection wants a doc, for its own `sub`. Returns nothing when the
   * request for the doc stands and is answered, so the hub answers from `docs`
   * at once; else a promise that settles with the source's answer, and rejects
   * with a `Refusal` when the source refuses the `sub` for another reason than
   * `not_found`.
   * @param {{kind: Kind, key: Key, client: HubConnection}} ref
   * @returns {Promise<void> | undefined}
   */
  load({ kind, key, client }) {
    const id = id_of(kind, key);
    this.#want(id, client);
    const r = this.reqs.get(id) ?? this.#ask(kind, key);
    // An explicit sub has its own turn. It can start the request already registered for a push.
    if (r.queued) {
      r.queued = false;
      this.#flush();
    }
    if (this.#held_while_away(id)) return undefined;
    // A request answered `not_found` is asked again at the next `hello`: the reader waits for that.
    if (!this.conn) this.#asking(r);
    return r.promise ?? undefined;
  }

  /**
   * A connection is owed a doc that another doc names (source rule 7): the hub's own `sub`, if none
   * stands. Returns a promise that settles once the source answered it, while it is being asked
   * for, so the hub can answer the doc that names it after its push; nothing once it is answered.
   * A doc refused while the connection waited is not asked for again by the relay of what it waited with.
   * @param {Kind} kind
   * @param {Key} key
   * @param {HubConnection} client
   * @param {import('./hub-common.mjs').PushBatch} [pushes] limits new requests from the same gather
   * @returns {Promise<void> | undefined}
   */
  want(kind, key, client, pushes) {
    const id = id_of(kind, key);
    this.#want(id, client);
    const r = this.reqs.get(id) ?? (this.#refused?.has(id) ? undefined : this.#ask(kind, key, pushes));
    if (this.#held_while_away(id)) return undefined;
    return r?.promise ?? undefined;
  }

  /** A connection stopped reading a doc. The last one to do so ends the request and drops the doc.
   * @param {Kind} kind
   * @param {Key} key
   * @param {HubConnection} client
   */
  unwant(kind, key, client) {
    const id = id_of(kind, key);
    const readers = this.wants.get(id);
    if (readers?.delete(client) && !readers.size) this.#drop(id);
  }

  /**
   * Whether a connection is counted among a doc's readers.
   * @param {Kind} kind
   * @param {Key} key
   * @param {HubConnection} client
   */
  wanted_by(kind, key, client) {
    return this.wants.get(id_of(kind, key))?.has(client) ?? false;
  }

  /**
   * The version to use in the owner's name, once the owner has sent a positive `ver_g`.
   * @returns {Version | null}
   */
  sendable_version() {
    if (this.ver_base === null || this.ver_g < 1) return null;
    return { ver_base: this.ver_base, ver_g: this.ver_g };
  }

  /**
   * Everything a closed connection read.
   * @param {HubConnection} client
   */
  release(client) {
    this.#kept.delete(client);
    for (const [id, readers] of [...this.wants]) if (readers.delete(client) && !readers.size) this.#drop(id);
    this.#release();
  }

  /**
   * Hands an action to the owner with its `actor` and `req` (source rules 4
   * and 5). Resolves with `{result, versions}` once the owner answered, after
   * the `tx` of its effect was relayed; rejects with the owner's `Refusal`.
   * Across a closed connection it is sent again under its `req`, so it runs
   * once (wire rule 16). A close refuses an already-sent action that lacks a
   * `req` as `transient`, since sending it again could run it twice.
   * @param {ActionName} name
   * @param {Kind} kind
   * @param {Key} key
   * @param {Record<string, unknown>} [params]
   * @param {{actor: Actor, version?: Version | null, req?: string, client?: HubConnection}} options
   * @returns {Promise<Outcome>}
   */
  run(name, kind, key, params = {}, { actor, version = null, req, client }) {
    return this.#request({ type: 'method', ...(req === undefined ? {} : { req }), name, kind, key, params,
      version, actor }, client);
  }

  /**
   * Forwards a `flux`, or with `value` undefined an `unflux`, with its actor. Settles with the owner's answer.
   * @param {Kind} kind
   * @param {Key} key
   * @param {Field} field
   * @param {{value: unknown, actor: Actor}} edit
   */
  flux(kind, key, field, { value, actor }) {
    /** @type {RequestBody} */
    const body = value === undefined ? { type: 'unflux', kind, key, field, actor } : { type: 'flux', kind, key, field, value, actor };
    return this.#request(body).then(() => undefined);
  }

  /**
   * Forwards a tab's `viewed` or `leaving`, one for one, and keeps the count to send again (source rule 12).
   * @param {Kind} kind
   * @param {Key} key
   * @param {Actor} actor
   * @param {boolean} on
   */
  presence(kind, key, actor, on) {
    const k = `${actor}\n${id_of(kind, key)}`;
    const n = (this.viewing.get(k)?.n ?? 0) + (on ? 1 : -1);
    if (n < 0) return;
    if (n) this.viewing.set(k, { kind, key, actor, n }); else this.viewing.delete(k);
    const c = this.#sendable_conn();
    if (c) this.#write(c, { type: on ? 'viewed' : 'leaving', kind, key, actor });
  }

  /**
   * The hub would relay `tx` before the members it names that this source is still asked for:
   * `waits` holds the promises `want` gave. Keeps the tx, and every tx after it, until each of
   * those is answered, then relays them as one tx (wire rule 6). Returns whether it kept the tx.
   * @param {HubConnection} client
   * @param {SourceTx} tx
   * @param {Promise<void>[]} [waits]
   */
  defer(client, tx, waits) {
    let kept = this.#kept.get(client);
    if (!kept) {
      if (!waits?.length) return false;
      const owed = [...this.reqs.values()].filter((r) => r.promise !== null && waits.includes(r.promise));
      if (!owed.length) return false;
      kept = { txs: [], owed, refused: this.#refused ?? new Set() };
      this.#kept.set(client, kept);
    }
    kept.txs.push(tx);
    return true;
  }

  // A list changed member-delivery mode. Relay its held changes under the new policy; a
  // member another list still needs can make this connection wait again.
  /** @param {HubConnection} client */
  reconsider(client) {
    const kept = this.#kept.get(client);
    if (!kept) return;
    kept.owed = [];
    this.#release();
  }

  // The owner commits; a hub has nothing of its own to commit for it.
  commit_pending() { return null; }

  unreserve() {}

  /**
   * One transport connection to the source, whoever opened it. `send(line)`
   * takes one line with its line feed; `close({code, why})` closes the
   * transport when this end ends the connection: a violation by its code,
   * `dead` after `dead_ms` of silence. Returns `{receive, receive_bytes,
   * closed, open}`: hand `receive` each line read, or `receive_bytes` each
   * chunk, and call `closed()` when the transport closed, also from inside
   * `send()`.
   *
   * The source speaks first, with `welcome`. The `hello` that answers it waits
   * until no older connection of this source is open (source rule 18).
   */
  /** @param {{send?: (line: string) => void, close?: SourceConnection['close_fn']}} [transport] */
  connect({ send, close = () => {} } = {}) {
    if (!this.hub) throw new Error('add the source to a hub before it connects');
    if (typeof send !== 'function') throw new TypeError('a connection needs send(line)');
    const now = Date.now();
    /** @type {SourceConnection} */
    const c = { send, close_fn: close, welcome: null, spoken: null, hello_sent: false, offline: false, closed: false, reader: null,
      sent_at: now, got_at: now, timer: null };
    c.timer = setInterval(() => this.#tick(c), Math.max(1, Math.min(this.alive_ms, this.dead_ms) / 4));
    c.timer.unref?.();
    this.conns.push(c);
    const split = lines((line) => this.#receive(c, line));
    return {
      receive: (/** @type {string | SourceMessage} */ line) => this.#receive(c, line),
      receive_bytes: (/** @type {Uint8Array} */ chunk) => {
        // A long line on a slow link comes in chunks for longer than `dead_ms`: each one is a delivery.
        if (chunk.length > 0) c.got_at = Date.now();
        try { split(chunk); } catch (e) { this.#failed(c, e); }
      },
      closed: () => this.#closed(c),
      get open() { return !c.closed; },
    };
  }

  /** Ends every connection, as a hub that drops this source. */
  close() {
    // Newest first: ending the oldest first would greet a successor only to end it (`#closed`).
    for (const c of [...this.conns].reverse()) this.#end(c, 'closed', 'the hub closed the connection');
  }

  /**
   * @param {DocId} id
   * @param {HubConnection} client
   */
  #want(id, client) {
    if (!this.wants.has(id)) this.wants.set(id, new Set());
    this.wants.get(id).add(client);
  }

  /**
   * Whether the doc held may be older than the version a hub would send it at: one of an earlier
   * run, one whose `sub` was refused, or one awaited. A resume cut off with its connection leaves
   * the doc as good as it was until the owner's `ver_g` passes what it was when the doc was asked for.
   * @param {DocId} id
   */
  stale(id) {
    const d = this.docs.get(id);
    if (!d) return false;
    if (this.#outdated(d)) return true;
    const r = this.reqs.get(id);
    return this.#awaited(r) && (this.conn !== null || this.ver_g > r.since);
  }

  // Whether a doc held is of an earlier run of the source, or had its `sub` refused.
  /** @param {HeldDoc} d */
  #outdated(d) {
    return d.ver_base !== this.ver_base || d.refused === true;
  }

  // While no connection is up, a doc held and not stale is answered from `docs`.
  /** @param {DocId} id */
  #held_while_away(id) {
    return !this.conn && this.docs.has(id) && !this.stale(id);
  }

  // The first request for a doc: one `sub`, whatever number of readers follow (source rule 6).
  /**
   * @param {Kind} kind
   * @param {Key} key
   * @param {import('./hub-common.mjs').PushBatch} [pushes]
   */
  #ask(kind, key, pushes) {
    const id = id_of(kind, key);
    /** @type {DocRequest} */
    const r = { kind, key, ...idle() };
    this.reqs.set(id, r);
    this.#asking(r);
    this.requests.push(this.#sub_entry(id, r));
    const before = pushes?.length === PUSH_WINDOW ? pushes.shift() : undefined;
    if (pushes) {
      const answered = r.promise.then(() => {}, () => {});
      // Register the answer now: a repeated gather shares it, and a kept tx can wait for it.
      if (before) {
        r.queued = true;
        pushes.push(before.then(() => {
          if (!r.queued || this.reqs.get(id) !== r) return;
          r.queued = false;
          const c = this.conn;
          try { this.#flush(); } catch (e) {
            console.error('gad hub:', e);
            if (c) this.#end(c, 'closed', 'write failed');
          }
        }).catch((e) => console.error('gad hub:', e)).then(() => answered));
      } else pushes.push(answered);
    }
    if (!before) this.#flush();
    return r;
  }

  // The doc is being asked for: a reader that comes meanwhile waits for the same answer.
  /** @param {DocRequest} r */
  #asking(r) {
    if (r.promise !== null) return;
    r.since = this.ver_g;
    r.promise = new Promise((resolve, reject) => { r.resolve = resolve; r.reject = reject; });
    // A reader the hub subscribed itself awaits nothing.
    r.promise.catch(() => {});
  }

  /**
   * @param {DocRequest} r
   * @param {boolean} [unbrought] no `tx` brought the doc since it was asked for
   */
  #settled(r, unbrought = false) {
    const { resolve } = r;
    Object.assign(r, idle());
    // Before anything that awaited the answer: the kept tx goes out ahead of the `ready` it holds back.
    this.#release();
    if (unbrought) this.#push_owed(r);
    resolve?.();
  }

  // The hub sent nothing of the doc while it was awaited, and no `tx` will: each connection that
  // wants it and does not subscribe it is relayed a change that names it alone, which pushes it
  // whole from `docs` when the tab asked for it or a doc it subscribes names it. Such a connection
  // waits for its push (`missing_pushes`), or had the doc withheld by `#relay_kept` before any push
  // of it was gathered.
  /** @param {DocRequest} r */
  #push_owed({ kind, key }) {
    const id = id_of(kind, key);
    const tx = this.#tx_now([{ kind, key }]);
    for (const hub of this.hubs) hub.relay(this, tx, [...hub.conns].filter((c) => !c.subs.has(id) && this.wanted_by(kind, key, c)));
  }

  // A `tx` of the owner's, at the version held now.
  /**
   * @param {Change[]} changes
   * @returns {SourceTx}
   */
  #tx_now(changes) {
    return /** @type {SourceTx} */ ({ type: 'tx', owner: this.owner, ver_base: this.ver_base, ver_g: this.ver_g, changes });
  }

  // The kept txs go out once no member they wait for is still being asked for: as one tx of whole
  // docs at the version held now, since a tab may have been answered a doc at a later version
  // meanwhile, which a kept patch could not build on. So they wait too while a doc they change is
  // itself asked for and not brought yet: what is held of it may be older than that version. The
  // relay may keep it again for what the new docs name. The answers that waited behind it follow.
  #release() {
    for (const [client, kept] of [...this.#kept]) {
      if (this.#kept.get(client) !== kept) continue; // a delivery can close or release another client
      if (kept.owed.some((r) => r.promise !== null && this.reqs.get(id_of(r.kind, r.key)) === r)) continue;
      if (kept.txs.some((tx) => tx.changes.some((ch) => this.#awaited(this.reqs.get(id_of(ch.kind, ch.key)))))) continue;
      this.#kept.delete(client);
      const before = this.#refused;
      this.#refused = kept.refused;
      try { this.#relay_kept(client, kept.txs); } finally { this.#refused = before; }
    }
    const waiting = this.#after.splice(0);
    for (const entry of waiting) this.#after_tx(entry);
  }

  // Whether a doc is being asked for and no `tx` has brought it since: what `docs` has of it, if
  // anything, is from before, and is not known to be current.
  /** @param {DocRequest | undefined} r */
  #awaited(r) {
    return r !== undefined && r.promise !== null && r.entry?.carried !== true;
  }

  /** @param {{client?: HubConnection, answer: () => void}} entry */
  #after_tx(entry) {
    if (entry.client ? this.#kept.has(entry.client) : this.#kept.size) this.#after.push(entry);
    else entry.answer();
  }

  /**
   * Relays kept txs from `docs`, as one tx at the source's present version. `#release` calls it only
   * when no doc in them is still awaited, so each one held is current, `refused` or `unread`, and
   * each one missing is `gone`. A `refused` or `unread` one is withheld: sent at the present
   * version, its data would pass for current, and the tab would drop an answer at an older one
   * (wire rule 2). A later answer brings the doc, or confirms it and `#relay_withheld` sends it.
   * @param {HubConnection} client
   * @param {SourceTx[]} kept
   */
  #relay_kept(client, kept) {
    /** @type {Map<DocId, Change>} */
    const changes = new Map();
    for (const tx of kept) {
      for (const ch of tx.changes) {
        const id = id_of(ch.kind, ch.key);
        const d = this.docs.get(id);
        // A doc no reader wants any more was dropped, not removed: nothing is relayed of it. Nor of
        // one held from an earlier run, or whose resume was refused or answered as unreadable.
        if (d ? this.#outdated(d) || d.unread === true : !this.reqs.has(id)) { changes.delete(id); continue; }
        // The list held goes with it, `[]` once cleared, also when no change here names its members:
        // the one that did may have been withheld.
        let c;
        if (d) {
          c = { kind: ch.kind, key: ch.key, ...(d.data === undefined ? {} : { data: d.data }), ...(d.members === undefined ? {} : { members: d.members }), ...d.fields,
            ...(d.deriving ? { deriving: true } : {}) };
        } else c = { kind: ch.kind, key: ch.key, gone: true };
        // Who made an earlier change of the doc still holds when this one names nobody.
        const named = 'by' in ch ? ch : changes.get(id);
        if (named && 'by' in named) c.by = named.by;
        changes.set(id, c);
      }
    }
    const tx = this.#tx_now([...changes.values()]);
    if (this.hubs.has(client.hub)) client.hub.relay(this, tx, [client]);
  }

  // A resume confirmed the doc held, and no `tx` brought it. What `#relay_kept` withheld of it while
  // it was `refused` or `unread` is current after all: each connection behind the version held, or
  // told a `not_live` beside it, is sent it whole, its list too, a cleared one as `members: []`.
  /** @param {HeldDoc} d */
  #relay_withheld(d) {
    const { kind, key } = d;
    const id = id_of(kind, key);
    const tx = this.#tx_now([{ kind, key }]);
    for (const client of [...this.wants.get(id) ?? []]) {
      const h = client.held.get(id);
      if (h && (h.ver_base !== d.ver_base || h.ver_g < d.ver_g || client.marked.has(id))) this.#relay_kept(client, [tx]);
    }
  }

  // The `sub` of a doc: a resume with the version held when the hub holds it (wire rule 7).
  /**
   * @param {DocId} id
   * @param {DocRequest} r
   */
  #sub_entry(id, r) {
    const d = this.docs.get(id);
    /** @type {RequestEntry} */
    const e = { doc: id, req: r, id: null, carried: false,
      body: { type: 'sub', kind: r.kind, key: r.key, ...(d ? { version: { ver_base: d.ver_base, ver_g: d.ver_g } } : {}) } };
    r.entry = e;
    return e;
  }

  // A patch off its base: a `tx` was lost, and the doc is resumed where its request stands (wire
  // rule 3). An open `sub` still to bring the doc is enough. One that brought it already may be
  // answered without it, so another goes behind it and takes its place.
  /**
   * @param {DocId} id
   * @param {DocRequest} r
   */
  #resume(id, r) {
    if (this.#awaited(r)) return;
    const before = r.entry;
    if (before && before.id === null) this.requests.splice(this.requests.indexOf(before), 1);
    this.#asking(r);
    const e = this.#sub_entry(id, r);
    if (before && this.resumes.delete(before)) this.resumes.add(e);
    this.requests.push(e);
    this.#flush();
  }

  // No reader is left: the doc is dropped, and one `unsub` goes where its request stands. Behind a
  // `sub` still open there, it ends that one (wire rule 17).
  /** @param {DocId} id */
  #drop(id) {
    this.wants.delete(id);
    this.docs.delete(id);
    const r = this.reqs.get(id);
    if (!r) return;
    this.reqs.delete(id);
    const e = r.entry;
    const unsent = e && e.id === null;
    if (unsent) this.requests.splice(this.requests.indexOf(e), 1);
    // A request that was sent stands on `conn`: every new connection is sent each of them again.
    const c = unsent ? null : this.#sendable_conn();
    if (c) {
      /** @type {RequestEntry} */
      const u = { doc: id, id: this.hub.next_id(), body: { type: 'unsub', kind: r.kind, key: r.key } };
      this.requests.push(u);
      this.#write(c, { ...u.body, id: u.id });
    }
    this.#release();
    // Behind the `unsub`: the word that the owner is back can bring a tab's `sub` of this doc (source rule 6).
    if (e) this.#resumed(e);
    // A hub request that waited on it ends: its connection has closed.
    r.resolve?.();
  }

  /**
   * @param {RequestBody} body
   * @param {HubConnection} [client]
   * @returns {Promise<Outcome>}
   */
  #request(body, client) {
    return new Promise((resolve, reject) => {
      this.requests.push({ body, client, id: null, resolve, reject });
      this.#flush();
    });
  }

  // The connection that requests can be written on now, or null.
  #sendable_conn() {
    const c = this.conn;
    return c && c.hello_sent && !c.closed && !c.offline ? c : null;
  }

  // Sends what is not on a connection yet, each under the hub's next id. Nothing goes out before
  // `hello` or after the source's `offline`: it waits for the next connection (source rule 18).
  #flush() {
    const c = this.#sendable_conn();
    if (!c) return;
    let i = 0;
    while (i < this.requests.length && this.#sendable_conn() === c) {
      const e = this.requests[i++];
      if (e.id !== null || e.req?.queued) continue;
      e.id = this.hub.next_id();
      this.#write(c, { ...e.body, id: e.id });
      // An answer delivered inside the write can remove an entry before the cursor.
      if (this.requests[i - 1] !== e) i = 0;
    }
  }

  /**
   * @param {SourceConnection} c
   * @param {{type: string}} msg
   */
  #write(c, msg) {
    if (c.closed) return;
    // Source rules 18 and 26: the old connection still carries answers to the source's reads. A `tx` there is
    // such an answer: the hub's own requests are held back by `#sendable_conn`, and the reader is `quiet`.
    if (c.offline && msg.type !== 'alive' && msg.type !== 'ack' && msg.type !== 'working' && msg.type !== 'tx'
      && !RemoteSource.#ANSWER_TYPES.has(msg.type)) return;
    c.sent_at = Date.now();
    c.send(encode(msg));
  }

  // The heartbeat (source.md, Transport), also on a connection that said `offline`.
  /** @param {SourceConnection} c */
  #tick(c) {
    const now = Date.now();
    if (now - c.got_at >= this.dead_ms) return this.#end(c, 'dead', `nothing for ${this.dead_ms} ms`);
    if (this.conn === c && now - c.sent_at >= this.alive_ms) this.#write(c, { type: 'alive' });
    return undefined;
  }

  /**
   * @param {SourceConnection} c
   * @param {string | SourceMessage} input a line, or its message
   */
  #receive(c, input) {
    if (c.closed) return;
    try {
      const msg = typeof input === 'string' ? decode(input) : input;
      c.got_at = Date.now();
      this.#on(c, msg);
    } catch (e) {
      this.#failed(c, e);
      return;
    }
    // The source's own requests, and what a relayed `tx` made the hub's tabs owe, are served now.
    if (!this.hub.auto) this.hub.flush();
  }

  /**
   * @param {SourceConnection} c
   * @param {unknown} e
   */
  #failed(c, e) {
    if (!(e instanceof Violation)) throw e;
    this.#end(c, e.code, e.why);
  }

  /**
   * @param {SourceConnection} c
   * @param {ViolationCode | 'dead' | 'closed'} code
   * @param {string} why
   */
  #end(c, code, why) {
    if (c.closed) return;
    this.#closed(c);
    c.close_fn({ code, why });
  }

  /**
   * @param {SourceConnection} c
   * @param {SourceMessage} msg
   */
  #on(c, msg) {
    if (msg.type === 'welcome') {
      if (c.welcome) throw new Violation('welcome_not_first', 'a second welcome');
      if (typeof msg.ver_base !== 'string' || typeof msg.owner !== 'string'
        || !Number.isInteger(msg.proto) || /** @type {number} */ (msg.proto) < 1) {
        throw new Violation('shape', 'a welcome without ver_base, owner or proto');
      }
      if (this.owner !== null && msg.owner !== this.owner) throw new Violation('shape', `${msg.owner} on the connection of ${this.owner}`);
      c.welcome = /** @type {Welcome} */ (msg);
      this.#hello();
      return;
    }
    if (!c.welcome) throw new Violation('before_welcome', `${msg.type} before welcome`);
    if (msg.type === 'alive') return;
    if (msg.type === 'offline') {
      c.offline = true;
      // Source rule 26: its open ids are still answered there, and nothing else is sent.
      if (c.reader) c.reader.quiet = true;
      this.on_state('offline');
      return;
    }
    if (READS.has(msg.type)) {
      this.#read(c, msg);
      return;
    }
    if (msg.type === 'tx') {
      this.#tx(c, msg);
      return;
    }
    // A sign of life for one request: the hub's own clock says `working` to the tab that waits.
    if (msg.type === 'working' || msg.type === 'ack') return;
    if (RemoteSource.#ANSWER_TYPES.has(msg.type)) {
      this.#answered(c, /** @type {Answer} */ (msg));
      return;
    }
    throw new Violation('shape', `a source sends no ${msg.type}`);
  }

  // The `hello` of the oldest open connection, once it is welcomed: then the hub resumes what it
  // holds, asks again for what it does not, also what the source refused and a reader still wants,
  // sends again what a close left open, and its tabs' standing `viewed` behind those (source rules
  // 12, 14, 15 and 18). One that said `offline` while it waited gets none, since nothing is sent
  // there any more: the next connection waits for its close.
  #hello() {
    const c = this.conns[0];
    if (!c || !c.welcome || c.offline || c.spoken !== null) return;
    const w = c.welcome;
    c.spoken = Math.min(this.proto, w.proto);
    if (c.spoken >= 2) {
      // <!-- not-tested: `#read` refuses every message the hub would close a reader for, so no line reaches `on_close` with the connection open -->
      const reader = this.hub.connect({ actor: this.actor, reader: this, send: (msg) => this.#write(c, msg),
        on_close: (code, why) => this.#end(c, 'shape', why) });
      if (c.closed || c.offline) {
        this.hub.close(reader);
        return;
      }
      c.reader = reader;
    }
    this.owner = w.owner;
    // A source that started again counts its transactions from the start.
    if (w.ver_base !== this.ver_base) {
      this.ver_base = w.ver_base;
      this.ver_g = 0;
      for (const r of this.reqs.values()) r.since = 0;
    }
    this.conn = c;
    // A doc with no data has no version to resume by: it is asked for anew.
    for (const [id, d] of this.docs) {
      if (d.data !== undefined) continue;
      this.docs.delete(id);
    }
    /** @type {RequestEntry[]} */
    const subs = [];
    // A `sub` still waiting to be sent is made anew with the rest, by what is held now.
    const others = this.requests.filter((e) => !RemoteSource.#REQUESTS[e.body.type].remade);
    const again = (/** @type {DocId} */ id, /** @type {DocRequest} */ r) => {
      this.#asking(r);
      subs.push(this.#sub_entry(id, r));
    };
    // A refusal ended the request of a doc, held or not, but not what its readers want (wire rule 8).
    for (const id of this.wants.keys()) {
      if (this.reqs.has(id)) continue;
      const [kind, key] = /** @type {[Kind, Key]} */ (parse_wire_id(id));
      this.reqs.set(id, { kind, key, ...idle() });
    }
    for (const id of this.docs.keys()) again(id, this.reqs.get(id));
    for (const [id, r] of this.reqs) if (!this.docs.has(id)) again(id, r);
    this.requests = [...subs, ...others];
    this.resumes = new Set(subs.filter((e) => this.docs.has(e.doc)));
    // The transport can deliver reads or cause a tab to subscribe inside the write. Those
    // subscriptions join the queue already built above and wait for the write to return.
    this.#write(c, { type: 'hello', proto: this.proto, build: this.build, ...(c.spoken >= 2 ? { actor: this.actor } : {}) });
    c.hello_sent = true;
    if (this.conn !== c) return;
    this.#flush();
    for (const v of this.viewing.values()) {
      for (let i = 0; i < v.n && this.#sendable_conn() === c; i++) {
        this.#write(c, { type: 'viewed', kind: v.kind, key: v.key, actor: v.actor });
      }
    }
    if (this.#sendable_conn() === c) this.on_state('up');
    if (this.conn === c && !this.resumes.size) this.#reach(null);
  }

  // Wire rule 21: the hub's tabs are told the owner cannot be reached, and told it can once every
  // doc the hub holds was resumed and answered, so what they hold is current when they hear it.
  /** @param {Down | null} down null: the owner is reachable */
  #reach(down) {
    if (!down === !this.unreachable) return;
    for (const hub of this.hubs) hub.reach(this, down);
  }

  // A resume sent with the last `hello` is answered, or its doc was released.
  /** @param {RequestEntry} e */
  #resumed(e) {
    if (this.resumes.delete(e) && !this.resumes.size && this.conn && !this.conn.closed) this.#reach(null);
  }

  // The source's own `sub`, `unsub` or `method` (source rules 19 to 21), served by the hub as a tab's.
  /**
   * @param {SourceConnection} c
   * @param {SourceMessage} msg
   */
  #read(c, msg) {
    if (this.conn !== c || c.spoken < 2) throw new Violation('above_proto', `a source's own ${msg.type} where proto 1 is spoken`);
    if (c.offline) throw new Violation('send_on_offline', `a source's own ${msg.type} after its offline`);
    if (!Number.isInteger(msg.id) || typeof msg.kind !== 'string' || typeof msg.key !== 'string') throw new Violation('shape', `a ${msg.type} without id, kind or key`);
    if ('actor' in msg || 'offset' in msg) throw new Violation('shape', `a source's own ${msg.type} carries no actor and no offset`);
    if ('push_members' in msg) throw new Violation('shape', 'a source requests its members individually');
    if (c.reader.jobs.has(msg.id)) throw new Violation('duplicate_id', `id ${msg.id} is already open`);
    c.reader.receive(msg);
  }

  /**
   * @param {SourceConnection} c
   * @param {Answer} msg
   */
  #answered(c, msg) {
    // Only an integer is looked up: an entry not sent yet has the `id` null.
    const e = Number.isInteger(msg.id) ? this.requests.find((r) => r.id === msg.id) : undefined;
    if (!e || this.conn !== c) throw new Violation('unknown_id', `${msg.type} for id ${msg.id}, which is not open here`);
    const type = RemoteSource.#REQUESTS[e.body.type];
    if (!type.answers.includes(msg.type)) throw new Violation('wrong_answer', `${msg.type} answers a ${e.body.type}`);
    // Checked while the request is still open, so that the close a violation brings leaves it to be asked again.
    type.check?.(this, e, msg);
    this.requests.splice(this.requests.indexOf(e), 1);
    type.answered(this, e, msg);
  }

  /**
   * @param {RequestEntry} e an action or flux
   * @param {Answer} msg
   */
  #outcome(e, msg) {
    // An answer follows the tx of its effect, which may be kept (`defer`).
    const answer = () => {
      if (msg.error) e.reject(new Refusal(msg.error.class, msg.error.why));
      else e.resolve({ result: msg.result, versions: msg.versions ?? [] });
    };
    this.#after_tx({ client: e.client, answer });
  }

  /**
   * Throws a `Violation` for an answer to a `sub` that source.md forbids.
   * @param {RequestEntry} e a `sub`
   * @param {Answer} msg
   */
  #check_sub(e, msg) {
    if (is_not_found(msg) && e.body.version) {
      throw new Violation('wrong_answer', 'a resume answered not_found');
    }
    // A `ready` for a doc released since is held to nothing.
    if (msg.type !== 'ready' || !this.#live(e)) return;
    const d = this.docs.get(e.doc);
    if (msg.unchanged && !(d && d.ver_base === msg.version?.ver_base && d.ver_g === msg.version?.ver_g)) {
      throw new Violation('unchanged_mismatch', `unchanged for a version of ${e.doc} the hub does not hold`);
    }
    // A doc brought and then removed before the `ready` is not held, and was carried (wire rule 5).
    if (msg.version && !d && !e.carried) throw new Violation('ready_before_data', `ready for ${e.doc} before any tx carried it`);
  }

  // Whether a `sub` is still the one its doc's request stands on.
  /** @param {RequestEntry} e a `sub` */
  #live(e) {
    return this.reqs.get(e.doc) === e.req && e.req.entry === e;
  }

  /**
   * @param {RequestEntry} e a `sub`
   * @param {Answer} msg
   */
  #sub_answered(e, msg) {
    this.#take_sub_answer(e, msg);
    this.#resumed(e);
  }

  /**
   * The `Refusal` of a source that gave no reason has `''` as its `why`.
   * @param {RequestEntry} e a `sub`
   * @param {Answer} msg
   */
  #take_sub_answer(e, msg) {
    const r = e.req;
    // The answer to a `sub` whose doc was released since says nothing any more.
    const live = this.#live(e);
    const not_found = is_not_found(msg);
    if ((msg.type === 'ready' || not_found) && msg.version) this.#seen(msg.version);
    if (!live) return;
    const d = this.docs.get(e.doc);
    if (msg.type === 'ready') {
      const unbrought = !e.carried;
      const unread = unbrought ? e.unread : undefined;
      // A `ready` with no version confirms nothing of the data held.
      const confirmed = (d?.refused === true || d?.unread === true) && unbrought && msg.version !== undefined;
      if (d && msg.version !== undefined) d.refused = d.unread = false;
      if (d && unread) {
        // What a `ready` that confirms the data puts back. A repeated such answer keeps the first.
        const not_live_read = d.not_live_read !== undefined ? d.not_live_read : d.fields.not_live ?? null;
        this.#take_fields(d, unread);
        d.not_live_read = not_live_read;
        d.refused = false;
        d.unread = true;
        for (const client of this.wants.get(e.doc) ?? []) client.hub.unread(this, unread, client);
      }
      if (confirmed) {
        if (d.not_live_read !== undefined) d.fields.not_live = d.not_live_read;
        delete d.not_live_read;
        this.#relay_withheld(d);
      }
      this.#settled(r, unbrought);
      return;
    }
    // `not_found` leaves the request standing: the source pushes the doc when its owner makes it
    // (source rules 7 and 9). A doc held here came by a `tx` of the request before this one, already
    // on its way at its `unsub`. The source has removed it since. A connection sent the doc before,
    // with data or as not live, is told it is gone, held or not; the relay reaches no other.
    if (not_found) {
      this.docs.delete(e.doc);
      const gone = this.#tx_now([{ kind: r.kind, key: r.key, gone: true }]);
      for (const hub of this.hubs) hub.relay(this, gone);
      this.#settled(r);
      return;
    }
    // Another class ends the request (wire rule 8). Each reader that waited is refused the same, and
    // the hub releases it for them; a doc held from before stays until its readers go, and is stale.
    // While a reader is left, the next `hello` asks for the doc again.
    if (d) d.refused = true;
    for (const kept of this.#kept.values()) if (kept.owed.includes(r)) kept.refused.add(e.doc);
    this.reqs.delete(e.doc);
    r.entry = null;
    this.#release();
    r.reject(new Refusal(msg.error?.class ?? 'internal', msg.error?.why ?? ''));
  }

  /** @param {Version} version */
  #seen(version) {
    if (version.ver_base === this.ver_base && version.ver_g > this.ver_g) this.ver_g = version.ver_g;
  }

  // The owner's transaction, taken as a tab takes one (wire rules 2 to 4), then relayed to the
  // hub's connections from `docs`. A change of a doc no request stands for is one whose `unsub`
  // is on its way.
  /**
   * @param {SourceConnection} c
   * @param {SourceMessage} msg a `tx`
   */
  #tx(c, msg) {
    if (this.conn !== c || msg.owner !== this.owner) throw new Violation('shape', `a tx of ${msg.owner} from ${this.owner}`);
    if (msg.ver_base !== this.ver_base) throw new Violation('shape', `a tx under ${msg.ver_base}, not the welcome's ver_base`);
    if (!Number.isInteger(msg.ver_g) || !Array.isArray(msg.changes)) throw new Violation('shape', 'a tx without ver_g or changes');
    const tx = /** @type {SourceTx} */ (msg);
    // Checked before any change is applied: a refused tx is not relayed, so it may change no doc.
    if (tx.changes.some((ch) => ch === null || typeof ch !== 'object' || Array.isArray(ch))) {
      throw new Violation('shape', 'a change that is no object');
    }
    if (tx.changes.some((ch) => 'tentative' in ch || 'append' in ch)) {
      throw new Violation('shape', 'tentative docs and streams do not cross this hop');
    }
    /** @type {TakenChange[]} */
    const changes = [];
    for (const sent of tx.changes) {
      // A source that clears a list with `null` is relayed as `[]` (wire.md, `members`).
      const ch = /** @type {TakenChange} */ (sent.members === null ? { ...sent, members: [] } : sent);
      const id = id_of(ch.kind, ch.key);
      const r = this.reqs.get(id);
      if (!r) continue;
      const applied = this.#apply(id, r, ch, tx);
      // A resume written there can bring a successor of a source that started again. The rest of this tx is of
      // the run before, and the answers to the successor's subs bring its docs.
      if (this.ver_base !== tx.ver_base) return;
      if (!applied) continue;
      // `pushed` was the source's word to the hub. The hub marks what it pushes its own readers.
      const change = { ...ch };
      delete change.pushed;
      // The tab keeps its list when a whole doc names no members, and may have been withheld the change
      // that cleared it.
      if ('data' in ch && !('members' in ch) && this.docs.get(id)?.members?.length === 0) change.members = [];
      changes.push(change);
    }
    if (tx.ver_g > this.ver_g) this.ver_g = tx.ver_g;
    if (!changes.length) return;
    const relayed = { type: 'tx', owner: tx.owner, ver_base: tx.ver_base, ver_g: tx.ver_g, changes };
    for (const hub of this.hubs) hub.relay(this, relayed);
  }

  // What a change says of a doc beside its data and version.
  /**
   * @param {HeldDoc} d
   * @param {TakenChange} ch
   */
  #take_fields(d, ch) {
    if ('members' in ch) d.members = ch.members;
    for (const f of DOC_FIELDS) if (f in ch) d.fields[f] = ch[f];
    if ('not_live' in ch) delete d.not_live_read; // the source's newer word
    d.deriving = ch.deriving === true;
  }

  // Applies one change to the doc held. Returns whether it changed anything a reader is owed.
  /**
   * @param {DocId} id
   * @param {DocRequest} r
   * @param {TakenChange} ch
   * @param {SourceTx} tx
   */
  #apply(id, r, ch, tx) {
    const d = this.docs.get(id);
    const same_run = d && d.ver_base === tx.ver_base;
    // A doc held is being asked for: nothing but the doc whole is taken until a tx brings it, and a
    // `not_live` waits for the `ready`. The changes after that tx, still before the `ready`, build on
    // it (wire rule 5).
    const resuming = d && this.#awaited(r);
    if (ch.gone) {
      if (same_run && tx.ver_g <= d.ver_g) return false;
      if (r.entry) r.entry.carried = true;
      this.docs.delete(id);
      // Also for a doc not held: the hub's tabs may have edits standing on it.
      return true;
    }
    if ('data' in ch) {
      // Wire rule 2 drops a doc at or below the version held. The doc that answers a resume is
      // taken at that version too: a field change may have moved the version past a lost `tx`,
      // and the source answers at the doc's own version. So is one for a doc held without data,
      // whose version is that of its `not_live`.
      if (same_run && (tx.ver_g < d.ver_g || (tx.ver_g === d.ver_g && !resuming && d.data !== undefined))) {
        if (tx.ver_g === d.ver_g) d.deriving = ch.deriving === true;
        return false;
      }
      const rec = held_doc(ch, tx, { data: ch.data, members: d?.members, fields: { ...d?.fields } });
      this.#take_fields(rec, ch);
      this.docs.set(id, rec);
      if (r.entry) r.entry.carried = true;
      return true;
    }
    // The source cannot read the doc: a `not_live` with no body, for a doc not held or held from an
    // earlier run of the source, whose data is dropped (source.md, A doc a source cannot read).
    if (ch.not_live && (!d || !same_run)) {
      const rec = held_doc(ch, tx, { data: undefined, members: undefined, fields: {} });
      this.#take_fields(rec, ch);
      this.docs.set(id, rec);
      if (r.entry) r.entry.carried = true;
      return true;
    }
    // Such a `not_live` during a resume of a doc of this run. It is the answer when the `ready` is
    // next, or was committed before the source read the resume, and then the doc whole follows. So it
    // waits on the `sub` with the changes of fields behind it, and the data held is still awaited.
    if (resuming && same_run && r.entry && !('patch' in ch) && (ch.not_live || r.entry.unread)) {
      const unread = { ...r.entry.unread, ...ch };
      delete unread.pushed;
      // A doc is deriving while its last change says so.
      if (ch.deriving !== true) delete unread.deriving;
      r.entry.unread = unread;
      return false;
    }
    if (!same_run || resuming || tx.ver_g <= d.ver_g) return false;
    if ('patch' in ch && d.data === undefined) {
      this.#resume(id, r);
      return false;
    }
    if ('patch' in ch) {
      if (ch.base !== d.ver_g) {
        this.#resume(id, r);
        return false;
      }
      d.data = merge_patch({ target: d.data, patch: ch.patch });
    }
    this.#take_fields(d, ch);
    // The next resume names the version of the data. No answer has confirmed that of an `unread` doc, and
    // named at a later change of its fields, data that changed before that would be answered `unchanged`.
    if ('patch' in ch || !d.unread) d.ver_g = tx.ver_g;
    return true;
  }

  // The transport closed, or this end ended the connection. The source's own requests end with
  // it, as a tab's. The hub's stay: a `sub` is asked again at the next `hello`, by version when
  // the doc is held, and an action is sent again under its `req`.
  /** @param {SourceConnection} c */
  #closed(c) {
    if (c.closed) return;
    c.closed = true;
    clearInterval(c.timer);
    this.conns.splice(this.conns.indexOf(c), 1);
    const was_current = this.conn === c;
    if (was_current) this.conn = null;
    for (const e of was_current ? [...this.requests] : []) {
      if (e.id === null) continue;
      e.id = null;
      if (!RemoteSource.#REQUESTS[e.body.type].lost(e.body)) continue;
      this.requests.splice(this.requests.indexOf(e), 1);
      if (e.req?.entry === e) e.req.entry = null;
      e.reject?.(new Refusal('transient', 'the connection to the source closed'));
    }
    if (was_current && !this.conn) {
      this.resumes.clear();
      this.#reach({ why: 'source unreachable' });
    }
    this.on_state('down');
    // After the word that it is down: releasing its reads writes to other owners, and a write can bring on
    // this source's successor.
    if (c.reader) this.hub.close(c.reader);
    // A successor that welcomed while this one was open has waited for this (source rule 18).
    this.#hello();
  }
}
