// Gad's hub: the server half of the wire protocol (protocol/wire.md). `Hub` is
// what a tab talks to: connections that are answered and fed the sources'
// transactions, filtered to what each connection subscribes. It exports
// `Source` (gad/memory-source.mjs), an in-memory owner, so client and source
// behaviour can be proven, and examples run, in one process. A source in another
// process is a `RemoteSource` (gad/hub-source.mjs), which the hub reads the same
// way: its docs are what that owner sent over the source hop (protocol/source.md).
// guide/stack.html shows where the hub and its sources sit among Gad's parts;
// guide/03-source-hub-link.html and guide/05-two-tabs.html show them running.
//
// @tt-about memory-hub
import { parse_wire_id, referents, UPDATING_AFTER_MS } from './wire.mjs';
import { DOC_FIELDS, field_of, id_of, Refusal, same, stream_end } from './hub-common.mjs';

export { DOC_FIELDS, Refusal };
export { KEEP_REQS, Source } from './memory-source.mjs';

/** @typedef {import('./memory-source.mjs').Source} Source */

// The brands keep apart texts that stand beside each other in signatures; on the wire all are strings.
/** @typedef {string & {readonly __brand: 'kind'}} Kind A kind's name. */
/** @typedef {string & {readonly __brand: 'key'}} Key A doc's key among those of its kind. */
/** @typedef {string & {readonly __brand: 'doc_id'}} DocId `kind/key`. */
/** @typedef {string & {readonly __brand: 'actor'}} Actor Who a connection or an action is for. */
/** @typedef {string & {readonly __brand: 'field'}} Field A field of a doc that a flux marks. */
/** @typedef {number | string} RequestId */
/** @typedef {'not_found' | 'denied' | 'transient' | 'internal'} ErrorClass */
/** @typedef {{class: ErrorClass, why: string}} WireError */
/** @typedef {{ver_base: string, ver_g: number}} Version */
/** @typedef {{owner: string, ver_base: string, ver_g: number}} OwnerVersion */
/** @typedef {{kind: Kind, key: Key}} Ref */
/** @typedef {Record<string, unknown>} DocData */
/** @typedef {Record<string, unknown>} Patch A JSON merge patch (RFC 7396). */
/** @typedef {Record<string, unknown> & {dry_run?: boolean}} ActionParams */
/**
 * @typedef {object} DocFields
 * @property {Record<string, {by: Actor, value: unknown}> | null} [flux]
 * @property {Actor[] | null} [viewers]
 * @property {unknown} [lock]
 * @property {{why?: string} | null} [not_live]
 */
/** @typedef {{id: string, at?: number, items?: unknown[]}} StreamInit */
/** @typedef {{id: string, at: number, items: {item: unknown, end: number}[]}} Stream Each item with the offset after it. */
/** @typedef {{stream: string, at: number, end: number, items: unknown[], more?: true}} StreamPart */
/**
 * @typedef {object} DocRecord A doc as its source holds it.
 * @property {Kind} kind
 * @property {Key} key
 * @property {DocData | undefined} data
 * @property {Ref[] | null} members
 * @property {DocFields} fields
 * @property {number} ver_g
 * @property {number} data_g
 * @property {Stream | null} stream
 * @property {boolean} [deriving]
 * @property {boolean} [unread] set by a source in another process that could not read the doc it holds
 */
/**
 * @typedef {Ref & DocFields & {data?: DocData, patch?: Patch, base?: number, members?: Ref[] | null,
 *   append?: unknown[], stream?: StreamInit, gone?: boolean, by?: Actor, deriving?: boolean,
 *   tentative?: boolean, pushed?: boolean}} Change One doc's change, as a source commits it.
 */
/** @typedef {Omit<Change, 'append'> & {append?: StreamPart}} TxChange A change as a `tx` carries it: its `append` is a part of the stream. */
/** @typedef {{type: 'tx', owner: string, ver_base: string, ver_g: number, changes: TxChange[]}} TxMessage */
/**
 * @typedef {Record<string, unknown> & {type: string, id?: RequestId, kind?: Kind, key?: Key, version?: Version | null,
 *   push_members?: boolean, offset?: {stream: string, end: number}, field?: Field, value?: unknown, name?: string,
 *   params?: ActionParams, req?: string, error?: WireError}} WireMessage
 */
/** @typedef {Ref & {data: DocData, actor?: Actor, client?: object}} Reservation */
/** @typedef {{result: unknown, versions: OwnerVersion[], tentative?: Reservation[]}} RunAnswer */
/** @typedef {(asked: {kind: Kind, key: Key, actor: Actor, version: Version | null, client: Connection}) => unknown} Load */
/**
 * @typedef {object} HubSource What a hub needs of a source: `Source`, or `RemoteSource` (see `Hub`).
 * @property {string} owner
 * @property {string} ver_base
 * @property {number} ver_g
 * @property {Set<Kind>} kinds
 * @property {Map<DocId, DocRecord>} docs
 * @property {Set<Hub>} hubs
 * @property {Map<DocId, Reservation>} reserved
 * @property {{why: string} | null} unreachable
 * @property {(name: string, kind: Kind, key: Key, params: ActionParams | undefined,
 *   opts: {actor: Actor, version?: Version | null, req?: string, client?: object}) => Promise<RunAnswer>} run
 * @property {(kind: Kind, key: Key, field: Field, mark: {value: unknown, actor: Actor}) => (void | Promise<unknown>)} flux
 * @property {(kind: Kind, key: Key, actor: Actor, on: boolean) => void} presence
 * @property {(client: object) => void} release
 * @property {(id: DocId) => boolean} [stale] whether the doc held may be older than the version it would be sent at
 * @property {(kind: Kind, key: Key) => void} unreserve
 * @property {() => Version} sendable_version the version, its `ver_g` at least 1, of what the hub sends in the owner's name
 * @property {() => unknown} commit_pending
 * @property {(hub: Hub) => void} [attach]
 * @property {(kind: Kind, key: Key) => boolean} [serves]
 * @property {Load} [load]
 * @property {(kind: Kind, key: Key, client: Connection) => unknown} [want]
 * @property {(kind: Kind, key: Key, client: Connection) => void} [unwant]
 * @property {(client: Connection) => void} [joined]
 * @property {(kind: Kind, key: Key, client: Connection) => boolean} [wanted_by]
 * @property {(client: Connection, tx: TxMessage, waits?: Promise<unknown>[]) => boolean} [defer]
 * @property {(client: Connection) => void} [reconsider]
 */
/** @typedef {Record<string, Record<string, {kind: Kind, many?: boolean, push?: boolean}>>} Relations By the naming kind, then its field. */
/**
 * @typedef {object} HubOptions
 * @property {string} ver_base
 * @property {string} [build]
 * @property {HubSource[]} [sources]
 * @property {Relations} [relations]
 * @property {boolean} [auto]
 * @property {number} [working_ms]
 * @property {number} [part_bytes]
 * @property {number} [part_items]
 * @property {number} [max_buffered]
 * @property {number} [leaving_ms]
 */
/**
 * @typedef {object} ConnectOptions
 * @property {Actor} actor
 * @property {unknown} [device] Only compared, by the source that tells devices apart.
 * @property {string | null} [build]
 * @property {(msg: WireMessage) => void} [send]
 * @property {(code: number, why: string) => void} [on_close] `why` is `''` when the close gives no reason.
 * @property {() => Promise<void>} [drained]
 * @property {() => number} [buffered]
 * @property {HubSource | null} [reader]
 */

const split = /** @type {(id: DocId) => [Kind, Key]} */ (parse_wire_id);

const utf8 = new TextEncoder();

// `msg` as the wire carries it (JSON), detached from the caller's objects; throws for one it cannot.
const as_wire = (/** @type {WireMessage} */ msg) => /** @type {WireMessage} */ (JSON.parse(JSON.stringify(msg)));

// Whether `offset` is one an item of the stream starts or ends at: the only places a tab can hold.
/** @param {Stream} st @param {number} offset */
const stream_holds = (st, offset) => offset === st.at || st.items.some((x) => x.end === offset);

// One part of a stream from `from` (wire rule 20): `{stream, at, end, items}` with at most
// `part_items` items of at most `part_bytes` bytes as JSON, and always one item when any is left;
// `more: true` when items follow it.
/**
 * @param {Stream} st
 * @param {number} from
 * @param {{part_bytes: number, part_items: number}} limits
 * @returns {StreamPart}
 */
function stream_part(st, from, { part_bytes, part_items }) {
  let i = from === st.at ? 0 : st.items.findIndex((x) => x.end === from) + 1;
  /** @type {unknown[]} */
  const items = [];
  let bytes = 0;
  let end = from;
  for (; i < st.items.length; i++) {
    const size = utf8.encode(JSON.stringify(st.items[i].item)).length + 1;
    if (items.length && (items.length >= part_items || bytes + size > part_bytes)) break;
    items.push(st.items[i].item);
    bytes += size;
    end = st.items[i].end;
  }
  /** @type {StreamPart} */
  const part = { stream: st.id, at: from, end, items };
  if (i < st.items.length) part.more = true;
  return part;
}

/** How long a request is open before its hub says `working`, and how often it says so again (ms; wire rule 18). */
export const WORKING_MS = 20_000;
/** The most bytes of items, as JSON, a hub sends of a stream in one part (wire rule 20). */
export const PART_BYTES = 64 * 1024;
// The most bytes a connection's transport may hold unsent: the message limit of wire.md § Transport,
// so the largest message sent to an idle tab stays within it.
export const MAX_BUFFERED = 16 * 1024 * 1024;

// What `Connection.held` has of a doc sent without its data, as when its source could not read it: a version
// of no source, so whoever compares it sends the doc whole once there is data to send.
/** @type {Version} */
const NO_DATA = Object.freeze({ ver_base: '', ver_g: 0 });

/**
 * @typedef {object} Edit A connection's standing edit of a field.
 * @property {Connection} conn
 * @property {{by: Actor, value: unknown}} mark
 * @property {number} serial higher for a newer edit, also between the hubs of one source
 * @property {boolean} [moved] whether its tab, closed here, goes on with it on another hub of the
 *   source. It counts for nothing from then on, and ends with its delay.
 * @property {boolean} [settled] whether a closed connection's edit that matches it is of another tab:
 *   it goes on with one already, or its connection had another value here before, so it is no resend
 * @property {Edit} [took] the closed connection's edit on another hub it goes on with, which is `moved`
 *   since. Kept until a request of this edit is accepted: when it is refused, that one stands again
 */
let last_edit = 0; // the last `serial` given to an edit: one count for all hubs of this process
/**
 * @typedef {object} FluxRequest A flux request its source has not answered.
 * @property {string} f its key of `Hub.fluxers`
 * @property {number} serial higher for a later request, also between the hubs of one source
 * @property {Edit[]} before this hub's edits when it came
 * @property {Edit[]} edits this hub's edits it left. `before` and `edits` are both empty in a request
 *   `#answered` sends, which changes no edit.
 * @property {boolean} left whether `#left` sent it: a refusal of that one is final
 * @property {Edit | undefined} held the edit whose mark the owner holds if it refuses this. It can
 *   have ended since, and so be in neither list. Correct once every earlier request is answered.
 *   Undefined once the doc is removed: the owner dropped the mark with it.
 * @property {Edit | undefined} latest the edit whose mark the owner holds if it accepts this. Both this
 *   and `held` are an edit of another hub on the source when that is the newest. When a
 *   later request is accepted first, `held` and `latest` both become that one's `latest`. It outlives
 *   a removal of the doc: the owner can still accept this on a doc made again at that id.
 */
/** @param {Edit[]} edits @param {Connection} conn */
const other_edit = (edits, conn) => edits.find((e) => e.conn !== conn)?.mark;
// The newest edit with the mark a doc has for the field.
const edit_of = (/** @type {Edit[]} */ edits, /** @type {Edit['mark'] | undefined} */ mark) => edits.find((e) => same(e.mark, mark));
// The standing edits of a field on every hub of its source: one hub's `own`, and `others` from
// `Hub.#edits_elsewhere`.
const newest_first = (/** @type {{own: Edit[], others: Edit[]}} */ { own, others }) =>
  [...own.filter((e) => !e.moved), ...others].sort((a, b) => b.serial - a.serial);
// What a connection is shown of a field the owner holds `mark` for: that mark, unless the connection
// wrote it or the newest of `standing`. Then it is the newest standing edit besides its own. While a
// newer edit is unanswered, the owner's mark is an older one's, which can have ended since: its writer
// is then found in `requested`, from `Hub.#requested_edits`.
const mark_shown = (/** @type {Connection} */ conn, /** @type {Edit['mark'] | undefined} */ mark,
  /** @type {{standing: Edit[], requested: Edit[]}} */ { standing, requested }) => {
  if (!mark) return undefined;
  const written = edit_of(standing, mark);
  const own = written ? written.conn === conn : requested.some((e) => e.conn === conn && same(e.mark, mark));
  return own || standing[0]?.conn === conn ? other_edit(standing, conn) : mark;
};

// The edit a request of `conn` replaced: the connection's from before, or the closed connection's
// that it took over, on this hub or on another.
const prior_edit = (/** @type {Connection} */ conn, /** @type {{before: Edit[], edits: Edit[]}} */ { before, edits }) =>
  before.find((e) => e.conn === conn) ?? before.find((e) => !edits.includes(e)) ?? edits.find((e) => e.conn === conn)?.took;
// Puts `prior` into `list` above the edits older than it.
function put_back(/** @type {Edit[]} */ list, /** @type {Edit} */ prior) {
  const at = list.findIndex((e) => e.serial < prior.serial);
  list.splice(at < 0 ? list.length : at, 0, prior);
}
// Both parts may contain a newline or any other separator.
const flux_key = (/** @type {DocId} */ id, /** @type {Field} */ field) => JSON.stringify([id, field]);
const flux_key_parts = (/** @type {string} */ f) => /** @type {[DocId, Field]} */ (JSON.parse(f));
const turn_key = (/** @type {string} */ order, /** @type {DocId} */ id) => `${order} ${id}`;

/** @typedef {{forced: {actor: Actor, jobs: RequestId[]}[]}} StopResult */
/** @typedef {{groups: Map<HubSource, TxChange[]>, seen: Set<DocId>, waits: Promise<unknown>[]}} Walk One gathering's state. */
/** @typedef {{n: number, source: HubSource | undefined}} View A connection's views of a doc, and the source that counts them. */
/**
 * @typedef {object} Takes What a hub does with one type of message.
 * @property {(hub: Hub, conn: Connection, msg: WireMessage, downgrade: boolean) => Promise<void> | void} serve
 *   returns a promise only for a request that takes time: an action, and a `sub` its source loads first
 * @property {string} [order] wire rule 17: on one connection, the messages of one class about one doc are
 *   served in the order sent. A method has no class: it waits for nothing and holds nothing back.
 * @property {'result' | 'nosub'} [refusal] a request's alone: the type of the answer that refuses it
 * @property {boolean} [read] a source sends it of its own on the source hop (source.md, A source that reads)
 * @property {boolean} [after_offline] a request served after `offline`, where others are refused
 * @property {(msg: WireMessage) => string | null} [invalid] why the message closes its connection
 * @property {(conn: Connection, msg: WireMessage) => void} [received] what is done as a request arrives
 * @property {(msg: WireMessage) => boolean} [without_members] whether it asks for a doc without its members
 */

/** One tab's connection to a hub. Messages it sends land in `out`, or go to `send` when given. */
class Connection {
  /** @type {Hub} */ hub;
  /** @type {Actor} */ actor;
  /** @type {ConnectOptions['send']} */ send_fn;
  /** @type {ConnectOptions['on_close']} */ on_close;
  /** @type {ConnectOptions['drained']} */ drained_fn;
  /** @type {ConnectOptions['buffered']} */ buffered_fn;
  /** @type {WireMessage[]} */ out;
  /** @type {Set<DocId>} */ subs;
  /** @type {Map<DocId, {stream: string, end: number}>} */ streams;
  /** @type {Map<DocId, Promise<unknown>>} */ parts;
  /** @type {Map<DocId, Version>} */ held;
  /** @type {Set<DocId>} */ marked;
  /** @type {Set<DocId>} */ released;
  /** @type {Set<DocId>} */ asked;
  /** @type {Set<DocId>} */ without_members;
  /** @type {Map<DocId, HubSource>} */ missing_pushes;
  /** @type {Map<RequestId, DocId>} */ open_subs;
  /** @type {Map<DocId, object>} */ standing_loads;
  /** @type {Map<RequestId, Version>} */ sent_whole;
  /** @type {number} */ serial;
  /** @type {Map<RequestId, ReturnType<typeof setInterval>>} */ working;
  /** @type {Map<string, Promise<unknown>>} */ turns;
  /** @type {Map<DocId, View>} */ viewing;
  /** @type {('drop' | 'duplicate' | 'reorder')[]} */ faults;
  /** @type {WireMessage[]} */ later;
  /** @type {boolean} */ closed;
  /** @type {RequestId[]} */ abandoned;
  /** @type {HubSource | null} */ reader;
  /** @type {boolean} */ quiet;
  /** @type {Set<HubSource>} */ told;
  /** @type {unknown} */ device;
  /** @type {Key | null} */ session;
  /** @type {Key | null} */ tab;

  /**
   * @param {Hub} hub
   * @param {Actor} actor
   * @param {Pick<ConnectOptions, 'send' | 'on_close' | 'drained' | 'buffered'>} io
   */
  constructor(hub, actor, { send, on_close, drained, buffered }) {
    this.hub = hub;
    this.actor = actor;
    this.send_fn = send;
    this.on_close = on_close;
    this.drained_fn = drained;
    this.buffered_fn = buffered;
    this.out = [];
    this.subs = new Set(); // doc ids subscribed, pushed ones included
    this.streams = new Map(); // doc id → {stream, end}: how far this connection was sent the doc's stream
    this.parts = new Map(); // doc id → the transfer still sending the rest of its stream in parts (wire rule 20)
    this.held = new Map(); // doc id → the {ver_base, ver_g} this connection was sent it at, or `NO_DATA`, kept after an unsub
    this.marked = new Set(); // doc ids whose `not_live` `unread` sent beside the version held: no change since has carried the field
    this.released = new Set(); // doc ids the tab unsubscribed and has not asked for again: never pushed
    this.asked = new Set(); // doc ids the tab sent `sub` for, served or `not_found`, and has not unsubscribed or been refused since
    this.without_members = new Set(); // explicit subscriptions whose members the hub should leave to the reader
    this.missing_pushes = new Map(); // doc id → upstream owner asked for a push that has not arrived
    this.open_subs = new Map(); // id of a `sub` in `jobs` → the doc id it names
    this.sent_whole = new Map(); // id of a `sub` in `open_subs` → the version of the last `tx` since it arrived that carried its doc whole
    this.standing_loads = new Map(); // doc id → the load for its standing request that a `denied` still ends: no `sub` has been open since it started
    this.serial = 0; // tells two connections of one actor apart in `Hub.demand`
    this.working = new Map(); // id received and not yet answered → the timer that says `working` for it (wire rule 18)
    this.turns = new Map(); // order class + doc id → the last message of that class still being served
    this.viewing = new Map(); // doc id → {n, source}: viewed without leaving, and who counts them
    this.faults = [];
    this.later = []; // the txs held back by reorder faults
    this.closed = false;
    this.abandoned = []; // the ids still open when the connection closed
    this.reader = null; // the source whose own reads this connection carries (source.md, A source that reads), else null
    this.quiet = false; // a reader whose source said `offline`: its open ids are answered, and nothing else is sent
    this.told = new Set(); // the sources this connection was told the hub cannot reach (wire rule 21)
    this.device = null; // what the consumer's hub tells devices apart by, when it does (gad/hub-session.mjs)
    this.session = null; // the keys of this connection's session and tab docs, set by a source's `joined`
    this.tab = null;
  }

  /** The ids received and not yet answered. @returns {Set<RequestId>} */
  get jobs() { return new Set(this.working.keys()); }

  /** Receives one message from the tab. @param {WireMessage} msg */
  receive(msg) { this.hub.receive(this, msg); }

  /** Closes the connection; what the hub has not processed from it is dropped. @param {{code?: number, why?: string}} [how] */
  close(how) { this.hub.close(this, how); }

  /**
   * Applies a transport fault to the next `tx`: `drop`, `duplicate` or `reorder` (sent after the one after it).
   * @param {'drop' | 'duplicate' | 'reorder'} kind
   */
  fault(kind) {
    if (!['drop', 'duplicate', 'reorder'].includes(kind)) throw new TypeError(`no fault ${kind}`);
    this.faults.push(kind);
  }

  /** A `tx` arrives as it is, a fault upstream of the hub's accounting. @param {Omit<TxMessage, 'type'>} tx */
  inject(tx) { this.#write({ type: 'tx', ...tx }); }

  /** Takes and returns the messages sent so far. */
  take() { return this.out.splice(0); }

  /** @param {WireMessage} msg */
  deliver(msg) {
    if (this.closed) return;
    if (msg.type === 'tx' && this.faults.length) {
      const f = this.faults.shift();
      if (f === 'drop') return;
      if (f === 'duplicate') this.#write(msg);
      if (f === 'reorder') { this.later.push(msg); return; }
    }
    this.#write(msg);
    if (msg.type === 'tx') for (const held of this.later.splice(0)) this.#write(held);
  }

  /** @param {WireMessage} msg */
  #write(msg) {
    const wire = as_wire(msg);
    if (this.send_fn) this.send_fn(wire); else this.out.push(wire);
    // A tab that reads slower than its docs change is closed at the bound and resumes by version,
    // so no connection holds more unsent than the bound and the message that passed it.
    if (this.buffered_fn?.() > this.hub.max_buffered) this.hub.close(this, { code: 1013, why: 'slow reader' });
  }
}

/**
 * The hub over in-memory `sources`. `relations` are the kinds' relation
 * declarations, `{kind: {field: {kind, many, push}}}` (`relations_of(Kind)`
 * gives a kind's); `auto` starts what arrives on a macrotask, for live use,
 * where tests call `flush()` themselves. Requests are served as they arrive:
 * a slow one holds back only the later ones of its own order class and doc on
 * its connection (wire rule 17). A request still open after `working_ms` is
 * said to be `working`, and again every `working_ms` until its answer, so a
 * page can tell it from a dead connection (wire rule 18). A doc's stream goes
 * out in parts of at most `part_bytes` bytes of items, and `part_items` items:
 * the first with the doc, the rest one `tx` each with other messages free to
 * go between, and the `ready` of a `sub` after the last (wire rule 20). A
 * connection whose transport holds more than `max_buffered` bytes unsent after
 * a send is closed with 1013: its tab reads slower than its docs change, and
 * resumes each doc by version on its next connection. A closed connection's
 * presence is committed `leaving_ms` after the close (the one delay), unless a
 * hub pass commits it sooner: a tab that reconnects and says `viewed` again
 * within it changes no doc's `viewers`.
 *
 * A source needs `owner`, `ver_base`, `ver_g`, `kinds`, `docs`, `hubs`,
 * `reserved`, `run`, `flux`, `presence`, `release`, `unreserve`,
 * `sendable_version` and `commit_pending`, as `Source` has them. Four more are optional, and are how a
 * source in another process counts its readers (gad/hub-source.mjs):
 * `serves(kind, key)` claims a doc it does not hold yet, `load` is given the
 * connection as `client`, `want(kind, key, client)` says a connection is owed a
 * doc another doc names, one its tab asked for before the source was added, or
 * one the hub sends it from that source, and `unwant(kind, key, client)` that it stopped reading one. Every source with `unwant` is told
 * that, also one that does not count the connection, for which it does nothing.
 * `release(client)` ends everything of a closed connection, and the optional `joined(client)` is told of each new one before its `welcome`.
 * The optional `wanted_by(kind, key, client)` tells `demand` whether the source
 * counts a connection among a doc's readers.
 */
export class Hub {
  /** @type {string} */ ver_base;
  /** @type {string} */ build;
  /** @type {Relations} */ relations;
  /** @type {boolean} */ auto;
  /** @type {number} */ working_ms;
  /** @type {number} */ part_bytes;
  /** @type {number} */ part_items;
  /** @type {number} */ max_buffered;
  /** @type {number} */ leaving_ms;
  /** @type {HubSource[]} */ sources;
  /** @type {number} */ ids;
  /** @type {number} */ connected;
  /** @type {Set<Connection>} */ conns;
  /** @type {Map<string, Edit[]>} */ fluxers;
  /** @type {Set<FluxRequest>} */ unanswered;
  /** @type {[Connection, WireMessage, boolean][]} */ queue;
  /** @type {number} */ work;
  /** @type {Promise<void> | null} */ running;
  /** @type {((value?: void) => void) | null} */ idle;
  /** @type {boolean} */ pumping;
  /** @type {boolean} */ relaying;
  /** @type {ReturnType<typeof setTimeout> | null} */ timer;
  /**
   * @type {{promise: Promise<StopResult>, resolve: (value: StopResult) => void,
   *   forced: StopResult['forced'], at: number, timer?: ReturnType<typeof setTimeout>} | null}
   */
  stopped;

  /** @type {ReadonlyMap<string, Takes>} by `msg.type`: a hub takes no other */
  static #TAKES = new Map(Object.entries({
    sub: {
      order: 'sub', refusal: 'nosub', read: true,
      invalid: (msg) => ('push_members' in msg && typeof msg.push_members !== 'boolean' ? 'push_members is a boolean' : null),
      received: (conn, msg) => {
        const id = id_of(msg.kind, msg.key);
        conn.open_subs.set(msg.id, id);
        conn.standing_loads.delete(id);
      },
      without_members: (msg) => msg.push_members === false,
      serve: (hub, conn, msg, downgrade) => hub.#load(conn, msg, downgrade),
    },
    unsub: { order: 'sub', refusal: 'result', read: true, after_offline: true, serve: (hub, conn, msg) => hub.#unsub(conn, msg) },
    // Wire rule 9: a method is acked on receipt; its result follows.
    method: { refusal: 'result', read: true, received: (conn, msg) => conn.deliver({ type: 'ack', id: msg.id }), serve: (hub, conn, msg) => hub.#method(conn, msg) },
    flux: { order: 'flux', refusal: 'result', serve: (hub, conn, msg) => hub.#flux(conn, msg, msg.value) },
    unflux: { order: 'flux', refusal: 'result', serve: (hub, conn, msg) => hub.#flux(conn, msg, undefined) },
    viewed: { order: 'presence', serve: (hub, conn, msg) => hub.#view(conn, msg, true) },
    leaving: { order: 'presence', serve: (hub, conn, msg) => hub.#view(conn, msg, false) },
  }));

  /** @param {HubOptions} options */
  constructor({ ver_base, build = 'dev', sources = [], relations = {}, auto = false, working_ms = WORKING_MS,
    part_bytes = PART_BYTES, part_items = Infinity, max_buffered = MAX_BUFFERED, leaving_ms = UPDATING_AFTER_MS }) {
    if (typeof ver_base !== 'string') throw new TypeError('a hub needs a ver_base');
    this.ver_base = ver_base;
    this.build = build;
    this.relations = relations;
    this.auto = auto;
    this.working_ms = working_ms;
    this.part_bytes = part_bytes;
    this.part_items = part_items;
    this.max_buffered = max_buffered;
    this.leaving_ms = leaving_ms;
    this.sources = [];
    this.ids = 0; // the last id of a request this hub sent a source: one count for the hub process (source rule 13)
    this.connected = 0; // the last `serial` given to a connection
    this.conns = new Set();
    this.fluxers = new Map(); // [doc id, field] → standing edits, newest first
    this.unanswered = new Set(); // flux requests their source has not answered, oldest first
    this.queue = [];
    this.work = 0; // requests being served that take time: actions, and subs their source loads
    this.running = null; // while `work` is not 0, the promise that settles when the hub is idle again
    this.idle = null; // resolves `running`
    this.pumping = false;
    this.relaying = false; // while `relay` sends a tx to its connections
    this.timer = null;
    this.stopped = null; // {promise, resolve, forced} once stop() ran
    for (const s of sources) this.add(s);
  }

  /** Whether `stop()` has run. */
  get stopping() { return this.stopped !== null; }

  /**
   * Attaches a source, also after the hub was made: one that registers while the hub runs. What the
   * connections already want of it is pushed, or asked of it, now (wire rules 6 and 8).
   * @param {HubSource} source
   * @returns {HubSource}
   */
  add(source) {
    // First, since it can refuse this hub: a refused source is then registered on neither side.
    source.attach?.(this);
    const added = !this.sources.includes(source);
    if (added) this.sources.push(source);
    source.hubs.add(this);
    if (added) this.#serve_standing(source);
    return source;
  }

  // Serves the docs wanted before their source was added: those a tab asked for itself, and those a
  // doc its connection subscribes names. One the source holds is pushed. For one it does not,
  // `#gather` tells a source in another process who wants it, and `relay` pushes it when it comes.
  // A doc an earlier source serves stays with that one. A doc whose `sub` is still open at a load is
  // not in `asked`: `#load` looks its source up again when that load ends.
  /** @param {HubSource} source */
  #serve_standing(source) {
    this.#follow_views(source, source.docs.values());
    for (const conn of [...this.conns]) {
      if (conn.closed || conn.quiet) continue;
      /** @type {DocId[]} */
      const ids = [];
      for (const id of new Set([...conn.asked, ...(conn.reader ? [] : this.#named(conn))])) {
        if (this.#source_of(...split(id)) !== source) continue;
        // `want` asks a source in another process. Any other that loads a doc for a tab's own `sub`
        // loads it for one that stands too.
        if (source.load && !source.want && conn.asked.has(id) && !conn.subs.has(id)) this.#track(this.#load_standing(conn, source, id));
        else ids.push(id);
      }
      this.#push_standing(conn, ids);
    }
  }

  // Loads a doc for a request that was answered `not_found` before its source was added, then pushes
  // it. Never rejects. `denied` ends the request, as it does for a `sub` (wire rule 8), unless a `sub`
  // of the doc is open as the load starts or arrives during it: that one's own answer decides. No `nosub` can tell the tab of any other failure, so the
  // request stands after it, and the doc is pushed when it changes. When another source serves the doc
  // as the load ends, neither ending does anything: `#serve_standing` or `relay` took the request to
  // that source as it was added or made the doc, and its own load can still refuse it.
  /** @param {Connection} conn @param {HubSource} source @param {DocId} id */
  async #load_standing(conn, source, id) {
    const [kind, key] = split(id);
    const moved = () => this.#source_of(kind, key) !== source;
    const load = {};
    if (![...conn.open_subs.values()].includes(id)) conn.standing_loads.set(id, load);
    try {
      await source.load({ kind, key, actor: conn.actor, version: null, client: conn });
      // The tab may have sent `unsub` meanwhile.
      if (!moved() && !conn.quiet && conn.asked.has(id)) this.#push_standing(conn, [id]);
    } catch (e) {
      const { class: refused } = error_of(e);
      if (refused === 'internal') console.error('gad hub:', e);
      if (refused !== 'denied' || moved() || conn.standing_loads.get(id) !== load) return;
      this.#end_refused(conn, id);
    }
  }

  // Pushes the docs of `ids` the connection neither subscribes nor released, with what they name.
  // No request waits for them, so nothing waits for the answers a source still owes.
  /** @param {Connection} conn @param {DocId[]} ids */
  #push_standing(conn, ids) {
    /** @type {Walk} */
    const walk = { groups: new Map(), seen: new Set(), waits: [] };
    for (const id of ids) this.#gather_pushed(conn, id, walk);
    this.#send_groups(conn, walk.groups);
  }

  /**
   * Says whether the hub can reach `source`'s owner (wire rule 21): `down` is
   * `{why}`, or null once it can again and holds every doc current. A source in
   * another process calls it (gad/hub-source.mjs). Each tab connection that
   * subscribes a doc of the owner is told now, and any other before the first
   * `tx` or answer about one of its docs; each one told is told when it ends.
   * It carries no version: the docs stay as their owner sent them.
   * @param {HubSource} source
   * @param {{why: string} | null} down
   */
  reach(source, down) {
    source.unreachable = down ?? null;
    for (const conn of this.#tabs()) {
      if (conn.closed) continue;
      if (down) {
        if ([...conn.subs].some((id) => source.docs.has(id))) this.#tell(conn, source);
      } else if (conn.told.delete(source)) conn.deliver({ type: 'upstream', owner: source.owner, down: null });
    }
  }

  /**
   * Passes on that a source in another process cannot read a doc: `not_live` alone, at the version
   * the connection holds, so it takes nothing else of the doc and keeps that version (wire rules 2
   * and 5). `relay` would name the source's present version. A connection sent nothing of the doc
   * is told nothing, nor is one whose data came from another source that still holds the doc: the
   * mark would stay once this source drops the doc. When that other source removed the doc since, the
   * `tx` names its owner, since a tab takes an owner beside a `ver_base` new to it for restarted (wire
   * rule 4). When no source has that `ver_base`, it was an earlier run's, or the connection was sent
   * no data (`NO_DATA`), and the `tx` names `source` at its own version of the doc.
   * @param {HubSource} source
   * @param {TxChange} ch with its `not_live` set
   * @param {Connection} conn
   */
  unread(source, { kind, key, not_live }, conn) {
    const id = id_of(kind, key);
    const at = conn.held.get(id);
    if (!at || !conn.subs.has(id) || conn.closed || conn.quiet || conn.reader === source) return;
    const from = at.ver_base === source.ver_base ? source : this.#sent_by_other(source, at);
    const theirs = from === source ? undefined : from?.docs.get(id);
    if (theirs && !unreadable(theirs)) return;
    this.#tell(conn, source);
    const version = from ? at : { ver_base: source.ver_base, ver_g: source.docs.get(id)?.ver_g ?? source.sendable_version().ver_g };
    conn.deliver({ type: 'tx', owner: (from ?? source).owner, ...version, changes: [{ kind, key, not_live }] });
    conn.marked.add(id);
  }

  // The source other than `source` whose present run a version is of.
  /** @param {HubSource} source @param {Version} version @returns {HubSource | undefined} */
  #sent_by_other(source, version) { return this.sources.find((s) => s !== source && s.ver_base === version.ver_base); }

  // Tells a tab connection, once, that the hub cannot reach a source it is about to hear of.
  /** @param {Connection} conn @param {HubSource} source */
  #tell(conn, source) {
    if (conn.reader || !source.unreachable || conn.told.has(source)) return;
    conn.told.add(source);
    conn.deliver({ type: 'upstream', owner: source.owner, down: source.unreachable });
  }

  /** The id of the next request this hub sends one of its sources (source rule 13). */
  next_id() { return ++this.ids; }

  /**
   * Who accounts for a doc now, one fresh object per open connection that does,
   * oldest first: `{connection, actor, session, tab, reader, request,
   * subscribed, push_pending, upstream}`. `reader` is the `owner` of the source
   * whose own reads the connection carries, else `null`. `request` is
   * `'pending'` while a `sub` is unanswered, `'standing'` once the tab asked and
   * has not sent `unsub` nor been refused, else `null`: `subscribed` with no
   * request is a push, or a doc whose later `sub` was refused.
   * `push_pending` is a doc that another names, or that the tab asked for before
   * its source was added, and that its source has yet to send, and
   * `upstream` that a source counts the connection among the doc's readers. It
   * reads only: nothing is sent, and no source is asked.
   * @param {Kind} kind
   * @param {Key} key
   */
  demand(kind, key) {
    const id = id_of(kind, key);
    const holders = [];
    for (const conn of this.conns) {
      const request = [...conn.open_subs.values()].includes(id) ? 'pending' : conn.asked.has(id) ? 'standing' : null;
      const subscribed = conn.subs.has(id);
      const push_pending = conn.missing_pushes.has(id);
      const upstream = this.sources.some((s) => s.wanted_by?.(kind, key, conn) === true);
      if (!request && !subscribed && !push_pending && !upstream) continue;
      const { serial: connection, actor, session, tab } = conn;
      holders.push({ connection, actor, session, tab, reader: conn.reader?.owner ?? null, request, subscribed, push_pending, upstream });
    }
    return holders;
  }

  /**
   * Opens a connection for `actor`; its first message is `welcome`. `drained()`,
   * when given, resolves once the transport has room again: the hub waits for
   * it between the parts of a stream. `buffered()`, when given, returns the
   * bytes the transport holds unsent: the hub asks it after each send and
   * closes the connection (1013) above `max_buffered`. `build` names the build this connection
   * is served, which its `welcome` carries; left out, that is the hub's own.
   *
   * With `reader`, a source, the connection carries that source's own reads
   * (source.md, A source that reads): it is answered as a tab is, under
   * `actor`, with these differences. It is sent no `welcome`, since the hop's
   * `hello` opened it. Its `sub` or `method` of a doc `reader` serves is
   * `denied` (source rule 22). Nothing a doc names is pushed to it (rule 23).
   * Once `quiet` it is sent its answers and nothing else (rule 26). `stop()`
   * neither tells it `offline` nor waits for it.
   * @param {ConnectOptions} options
   * @returns {Connection}
   */
  connect({ actor, device = null, build = null, send, on_close, drained, buffered, reader = null }) {
    if (this.stopping && !reader) throw new Error('the hub is stopping');
    const conn = new Connection(this, actor, { send, on_close, drained, buffered });
    conn.reader = reader;
    conn.device = device;
    conn.serial = ++this.connected;
    this.conns.add(conn);
    // Before the welcome: the connection has no sub yet, so what a source commits here is not sent on it.
    for (const s of this.sources) s.joined?.(conn);
    if (!reader) {
      conn.deliver({ type: 'welcome', ver_base: this.ver_base, build: build ?? this.build, actor,
        ...(conn.session == null ? {} : { session: conn.session, tab: conn.tab }) });
    }
    return conn;
  }

  /**
   * Takes one message from a connection. A request's id becomes a job until its
   * one answer; an id already open, or a type the hub does not take, closes the
   * connection (1008), since no answer could be told apart. A request after
   * `offline` is answered `transient` without running (wire rule 13).
   * @param {Connection} conn
   * @param {WireMessage} msg
   */
  receive(conn, msg) {
    if (conn.closed) return;
    const takes = Hub.#TAKES.get(msg.type);
    const invalid = takes?.invalid?.(msg);
    if (invalid) return this.close(conn, { code: 1008, why: invalid });
    if (conn.reader && !takes?.read) return this.close(conn, { code: 1008, why: `a source sends no ${msg.type}` });
    if (!takes) return this.close(conn, { code: 1008, why: `the hub receives no ${msg.type}` });
    if (takes.refusal) {
      if (conn.working.has(msg.id)) return this.close(conn, { code: 1008, why: `id ${msg.id} is already open` });
      // Before the ack: a close that sending it brings on ends this job's timer with the others.
      this.#working(conn, msg.id);
      takes.received?.(conn, msg);
      if (conn.closed) return;
    }
    this.queue.push([conn, msg, this.stopping && !conn.reader]);
    if (this.auto && !this.timer) this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 0);
  }

  // Wire rule 18: a job still open after `working_ms` says so, and again every `working_ms`, until
  // its answer or the close ends the timer. A page sees no ping, so this is what tells it a slow
  // request from a dead connection. A quiet reader is sent none (source rule 26). The timer holds
  // no process open.
  /** @param {Connection} conn @param {RequestId} id */
  #working(conn, id) {
    const timer = setInterval(() => { if (!conn.quiet) conn.deliver({ type: 'working', id }); }, this.working_ms);
    timer.unref?.();
    conn.working.set(id, timer);
  }

  /** @param {Connection} conn @param {RequestId} id */
  #worked(conn, id) {
    clearInterval(conn.working.get(id));
    conn.working.delete(id);
  }

  /**
   * Starts everything received and resolves once the hub is idle: nothing
   * queued and nothing being served. A request is served when it is started,
   * whatever is still being served, except behind an earlier one of its order
   * class and doc on its connection (wire rule 17). After each pass, and each
   * time a request that took time ends, pending presence is committed and
   * drained connections are closed.
   */
  flush() {
    this.#pump();
    return this.running ?? Promise.resolve();
  }

  #pump() {
    if (this.pumping) return; // called from an answer's `send`: the loop below takes what that queued
    this.pumping = true;
    try {
      do {
        while (this.queue.length) {
          const [conn, msg, late] = this.queue.shift();
          if (!conn.closed) this.#start(conn, msg, late);
        }
        for (const s of this.sources) s.commit_pending();
      } while (this.queue.length);
      this.#drain();
    } finally {
      this.pumping = false;
      if (!this.work && this.idle) {
        const idle = this.idle;
        this.idle = this.running = null;
        idle();
      }
    }
  }

  // Serves one message now, or behind the earlier one of its order class and doc on its connection
  // while that is still being served. What takes time is counted as work until it ends.
  /** @param {Connection} conn @param {WireMessage} msg @param {boolean} late */
  #start(conn, msg, late) {
    const order = Hub.#TAKES.get(msg.type).order;
    const key = order && turn_key(order, id_of(msg.kind, msg.key));
    const before = key && conn.turns.get(key);
    const run = before ? before.then(() => this.#serve(conn, msg, late)) : this.#serve(conn, msg, late);
    if (!(run instanceof Promise)) return;
    if (key) {
      conn.turns.set(key, run);
      run.then(() => { if (conn.turns.get(key) === run) conn.turns.delete(key); });
    }
    this.#track(run);
  }

  // Counts `run`, a promise that never rejects, as work until it ends: the hub is not idle before.
  /** @param {Promise<unknown>} run */
  #track(run) {
    this.work++;
    this.running ??= new Promise((resolve) => { this.idle = resolve; });
    run.then(() => { this.work--; this.#pump(); });
  }

  // One message, answered once whatever happens: a request after `offline` is refused unrun (wire
  // rule 13), and one that fails unexpectedly is answered `internal`. Returns a promise, which
  // never rejects, only when the request takes time.
  /**
   * @param {Connection} conn
   * @param {WireMessage} msg
   * @param {boolean} late
   * @returns {Promise<void> | undefined}
   */
  #serve(conn, msg, late) {
    if (conn.closed) return undefined;
    const takes = Hub.#TAKES.get(msg.type);
    const list = takes.without_members?.(msg) ? id_of(msg.kind, msg.key) : null;
    const new_mode = list !== null && !conn.without_members.has(list);
    const failed = (/** @type {unknown} */ e) => {
      // A sub its source answers `not_found` stands, and its setting with it (wire rules 6 and 8).
      const stands = /** @type {{class?: unknown} | null | undefined} */ (e)?.class === 'not_found' && conn.asked.has(list);
      if (new_mode && !stands) {
        conn.without_members.delete(list);
        // A list still subscribed pushes its members again. `relay` left out those it came to name meanwhile.
        const d = conn.subs.has(list) && !conn.reader ? this.#source_of(msg.kind, msg.key)?.docs.get(list) : undefined;
        if (d) this.#push_standing(conn, [...this.#members(d)]);
      }
      // A failed presence message has nothing to answer.
      if (msg.id !== undefined && conn.working.has(msg.id)) this.#refuse(conn, msg, error_of(e));
      else console.error('gad hub:', e);
    };
    try {
      if (late && takes.refusal && !takes.after_offline) {
        this.#refuse(conn, msg, { class: 'transient', why: 'offline' });
        return undefined;
      }
      // A concurrent push can deliver this very list while its source is loading it.
      if (new_mode) conn.without_members.add(list);
      const run = takes.serve(this, conn, msg, new_mode && conn.subs.has(list));
      return run instanceof Promise ? run.catch(failed) : undefined;
    } catch (e) {
      failed(e);
      return undefined;
    }
  }

  /**
   * Says `offline` on every connection and closes each once its jobs are
   * answered, or at `timeout` ms. Resolves, once no connection is left, to
   * `{forced: [{actor, jobs}]}`: the ids each connection the deadline closed
   * still had open, which the tabs send again (wire rule 14). A later call
   * gives the same promise, and its `timeout` counts if it ends sooner.
   * @param {{timeout?: number}} [options]
   * @returns {Promise<StopResult>}
   */
  stop({ timeout } = {}) {
    if (this.stopped) {
      this.#deadline(timeout);
      return this.stopped.promise;
    }
    let resolve;
    /** @type {Promise<StopResult>} */
    const promise = new Promise((r) => { resolve = r; });
    this.stopped = { promise, resolve, forced: [], at: Infinity };
    for (const c of this.#tabs()) c.deliver({ type: 'offline' });
    this.#drain();
    this.#deadline(timeout);
    this.#settled();
    return promise;
  }

  // Closes what is still open `timeout` ms from now, unless an earlier call's deadline comes first.
  /** @param {number} [timeout] */
  #deadline(timeout) {
    if (timeout === undefined || !this.#tabs().length) return;
    const at = Date.now() + timeout;
    if (at >= this.stopped.at) return;
    clearTimeout(this.stopped.timer);
    this.stopped.at = at;
    const t = setTimeout(() => {
      for (const c of this.#tabs()) {
        this.stopped.forced.push({ actor: c.actor, jobs: [...c.jobs] });
        this.close(c, { code: 1001, why: 'stop deadline' });
      }
    }, timeout);
    t.unref?.();
    this.stopped.timer = t;
  }

  // The connections of tabs. A reader's lives and ends with its source's connection (gad/hub-source.mjs).
  #tabs() { return [...this.conns].filter((c) => !c.reader); }

  #settled() {
    if (!this.stopped || this.#tabs().length) return;
    clearTimeout(this.stopped.timer);
    this.stopped.resolve({ forced: this.stopped.forced });
  }

  /**
   * Closes a connection: `how` is `{code, why}` for the transport. Open ids become `abandoned`.
   * @param {Connection} conn
   * @param {{code?: number, why?: string}} [how]
   */
  close(conn, how = {}) {
    if (conn.closed) return;
    conn.closed = true;
    this.queue = this.queue.filter(([c]) => c !== conn);
    conn.abandoned = [...conn.jobs];
    for (const id of conn.abandoned) this.#worked(conn, id);
    conn.open_subs.clear();
    conn.sent_whole.clear();
    // Its presence and flux end one delay after the close (`#left`): a tab that reconnects within it
    // says `viewed` and its standing flux again (gad/link.mjs), and no other tab sees a change.
    const fluxed = [...this.fluxers].filter(([, edits]) => edits.some((e) => e.conn === conn)).map(([f]) => f);
    if (conn.viewing.size || fluxed.length) setTimeout(() => this.#left(conn, fluxed), this.leaving_ms).unref?.();
    // The tentative docs it reserved and nobody added end with it. A release can commit, so when a send
    // of `relay` brought this close on, it waits until every connection of every hub has the tx being
    // relayed: a tab sent the newer one first would drop that tx (wire rule 2).
    const release = () => { for (const s of this.sources) s.release(conn); };
    if (this.relaying) queueMicrotask(release); else release();
    this.conns.delete(conn);
    conn.on_close?.(how.code ?? (this.stopping ? 1001 : 1000), how.why ?? '');
    this.#settled();
  }

  // A transport's close may have no hub pass after it. Commit the end of presence and edits here.
  /** @param {Connection} conn @param {string[]} fluxed the keys of `fluxers` */
  #left(conn, fluxed) {
    /** @type {Set<HubSource>} */
    const sources = new Set();
    for (const [id, { n, source }] of conn.viewing) {
      const [kind, key] = split(id);
      if (!source) continue;
      for (let i = 0; i < n; i++) source.presence(kind, key, conn.actor, false);
      sources.add(source);
    }
    conn.viewing.clear(); // ended: a later call for one of its flux fields ends none twice
    for (const f of fluxed) {
      if (!this.fluxers.get(f)?.some((e) => e.conn === conn)) continue;
      const [id, field] = flux_key_parts(f);
      const [kind, key] = split(id);
      const source = this.#source_of(kind, key);
      if (!source) continue;
      try { this.#edit(source, conn, kind, key, { field, value: undefined })?.catch(() => {}); } catch { continue; } // a source that refuses to take it back
      sources.add(source);
    }
    for (const s of sources) s.commit_pending();
  }

  /** Detaches from the sources, as a hub process that ends. */
  detach() { for (const s of this.sources) s.hubs.delete(this); }

  #drain() {
    if (!this.stopping) return;
    for (const c of this.#tabs()) if (!c.jobs.size && !this.queue.some(([q]) => q === c)) this.close(c);
  }

  // The source of a doc: the one that holds it, else the one that reserved it as tentative, else
  // the one that says it serves it, else the first that owns its kind. Several sources may own one
  // kind (source.md, Scope).
  /** @param {Kind} kind @param {Key} [key] @returns {HubSource | undefined} */
  #source_of(kind, key) {
    if (key !== undefined) {
      for (const s of this.sources) if (s.docs.has(id_of(kind, key))) return s;
      for (const s of this.sources) if (s.reserved.has(id_of(kind, key))) return s;
      for (const s of this.sources) if (s.serves?.(kind, key)) return s;
    }
    return this.sources.find((s) => s.kinds.has(kind));
  }

  // A source other than `source` that holds the doc.
  /** @param {HubSource} source @param {DocId} id @returns {HubSource | undefined} */
  #holder_beside(source, id) { return this.sources.find((s) => s !== source && s.docs.has(id)); }

  // Whether another source holds a doc `source` removed and may serve it to this connection: a
  // reading source is served neither its own docs nor a doc with a stream.
  /** @param {Connection} conn @param {HubSource} source @param {DocId} id */
  #stays(conn, source, id) {
    const holder = this.#holder_beside(source, id);
    return !!holder && !(conn.reader && (holder === conn.reader || holder.docs.get(id).stream));
  }

  // Sends a doc another source removed as its holder has it, unless the connection was sent that
  // already. Of one the holder cannot read, its `not_live` goes into `walk.unread`, for `unread` to
  // send: no source holds the data the connection has. A holder whose data may be old is asked, and the
  // connection is looked at again once it answers: a resume answered `unchanged` brings no `tx`.
  // Either way the holder counts the connection, so another reader's `unsub` does not drop the doc
  // there. A version of the holder's in `held` says its data was sent: `relay` sends the doc whole, or
  // moves no version, when a change with no body meets a version of another source, and a doc sent
  // without its data is held as `NO_DATA`.
  /**
   * @param {Connection} conn
   * @param {DocId} id
   * @param {Walk & {unread: [HubSource, TxChange][]}} walk
   */
  #gather_holder(conn, id, walk) {
    const [kind, key] = split(id);
    const holder = this.#source_of(kind, key);
    const d = holder.docs.get(id);
    const at = conn.held.get(id);
    const asked = conn.closed ? undefined : holder.want?.(kind, key, conn); // a closed one would never be released
    if (holder.stale?.(id)) {
      asked?.then(() => {
        if (conn.closed || conn.quiet || !conn.subs.has(id)) return;
        /** @type {Walk & {unread: [HubSource, TxChange][]}} */
        const again = { groups: new Map(), seen: new Set(), waits: [], unread: [] };
        this.#gather_holder(conn, id, again);
        // The holder's own answer has told the connection when that one cannot read the doc.
        for (const [s, c] of again.unread) if (s !== holder) this.unread(s, c, conn);
        this.#send_groups(conn, again.groups);
      }, () => {}); // refused: a later answer that confirms the doc sends it
      return;
    }
    if (!d) return; // the holder removed it too while it was asked
    if (unreadable(d)) {
      const { not_live } = d.fields;
      if (not_live) walk.unread.push([holder, { kind, key, not_live }]);
      return;
    }
    if (at?.ver_base === holder.ver_base && at.ver_g >= d.ver_g) return;
    this.#gather(conn, id, 'sub', walk);
  }

  // Source rule 22 ("Each doc comes under its own owner's version"), its second sentence: a source
  // reads only docs of other owners, so its `sub` or `method` of a doc it serves itself is `denied`.
  /** @param {Connection} conn @param {HubSource | undefined} source @returns {WireError | null} */
  #own(conn, source) {
    return conn.reader && source === conn.reader ? { class: 'denied', why: 'a source reads only docs of other owners' } : null;
  }

  // The one answer to a job. A second answer is a hub bug and throws; a closed
  // connection's ids were accounted for as abandoned when it closed. An answer
  // JSON cannot write, as an action's result with a BigInt or a cycle, throws
  // with the job still open, so `#serve` answers it `internal`.
  /** @param {Connection} conn @param {WireMessage} msg the answer */
  #answer(conn, msg) {
    if (conn.closed) return;
    if (!conn.working.has(msg.id)) throw new Error(`id ${msg.id} answered twice or never asked`);
    const wire = as_wire(msg);
    conn.open_subs.delete(msg.id);
    conn.sent_whole.delete(msg.id);
    this.#worked(conn, msg.id);
    conn.deliver(wire);
  }

  /** @param {Connection} conn @param {WireMessage} msg the request @param {WireError} error */
  #refuse(conn, msg, error) {
    this.#answer(conn, { type: Hub.#TAKES.get(msg.type).refusal, id: msg.id, error });
  }

  // `viewed` (`on`) or `leaving`. A view ends at the source that counted it.
  /** @param {Connection} conn @param {WireMessage} msg @param {boolean} on */
  #view(conn, msg, on) {
    const { kind, key } = msg;
    const id = id_of(kind, key);
    const view = conn.viewing.get(id) ?? { n: 0, source: undefined };
    if (!on && !view.n) return;
    if (!view.source) this.#move_view(conn, id, view, this.#source_of(kind, key));
    view.source?.presence(kind, key, conn.actor, on);
    view.n += on ? 1 : -1;
    if (view.n) conn.viewing.set(id, view); else conn.viewing.delete(id);
  }

  // Counts a connection's views of a doc at `source` in place of the one that counted them.
  /** @param {Connection} conn @param {DocId} id @param {View} view @param {HubSource | undefined} source */
  #move_view(conn, id, view, source) {
    const [kind, key] = split(id);
    for (let i = 0; i < view.n; i++) {
      view.source?.presence(kind, key, conn.actor, false);
      source?.presence(kind, key, conn.actor, true);
    }
    view.source = source;
  }

  // Views counted where no doc is move to a source that holds it: to `source` when it came to hold
  // the doc, and from it to another holder when it removed the doc.
  /** @param {HubSource} source @param {Iterable<Ref>} changes */
  #follow_views(source, changes) {
    /** @type {Set<HubSource>} */
    const moved = new Set();
    for (const { kind, key } of changes) {
      const id = id_of(kind, key);
      const holder = source.docs.has(id) ? source : this.#holder_beside(source, id);
      if (!holder) continue;
      for (const conn of this.conns) {
        const view = conn.viewing.get(id);
        if (!view || view.source === holder || view.source?.docs.has(id)) continue;
        if (view.source) moved.add(view.source);
        moved.add(holder);
        this.#move_view(conn, id, view, holder);
      }
    }
    // Not from here: the source may be in the middle of the commit this relays.
    if (moved.size) queueMicrotask(() => { for (const s of moved) s.commit_pending(); });
  }

  /**
   * @param {Connection} conn
   * @param {WireMessage} msg a `sub`
   * @param {boolean} downgrade
   * @returns {Promise<void> | void}
   */
  #load(conn, msg, downgrade) {
    const { kind, key } = msg;
    const id = id_of(kind, key);
    const source = this.#source_of(kind, key);
    const own = this.#own(conn, source);
    if (own) return this.#refuse(conn, msg, own);
    // `client` lets a source in another process count this connection among the doc's readers.
    let loading;
    try {
      loading = source?.load?.({ kind, key, actor: conn.actor, version: msg.version ?? null, client: conn });
    } catch (e) { loading = Promise.reject(e); } // a load that throws refuses as one that rejects does
    if (typeof loading?.then !== 'function') return this.#sub(conn, msg, downgrade);
    // Nothing is kept of the request while it loads: the doc is answered as it is when the load ends.
    // Another source can serve the doc by then, as one added meanwhile, which `#serve_standing` leaves
    // to this: that one is then asked.
    const moved = () => this.#source_of(kind, key) !== source;
    return Promise.resolve(loading).then(
      () => { if (!conn.closed) return moved() ? this.#load(conn, msg, downgrade) : this.#sub(conn, msg, downgrade); },
      (e) => {
        // A refusal by a source that no longer serves the doc does not answer the tab. It ends the
        // read there, as `#end_refused` does, and a failure is logged, since no `nosub` tells of it.
        if (!conn.closed && moved()) {
          const { class: refused } = error_of(e);
          if (refused === 'internal') console.error('gad hub:', e);
          if (refused !== 'not_found' && !conn.subs.has(id) && conn.missing_pushes.get(id) !== source) source.unwant?.(kind, key, conn);
          return this.#load(conn, msg, downgrade);
        }
        // `not_found` is no refusal but the answer of a source without the doc: the request stands
        // until its `unsub`. A doc made since the load read is sent now: `relay` passed this
        // connection by as it was made, since a `sub` still loading is not in `asked`. `#sub` also
        // answers a resume, with `gone` (wire rule 7), and the connection a tentative doc is reserved
        // for, with that doc: a load finds none in either case.
        if (e?.class === 'not_found' && !conn.closed) {
          const reserved = !conn.reader && source.reserved.get(id)?.client === conn;
          if (source.docs.has(id) || msg.version || reserved) return this.#sub(conn, msg, downgrade);
          conn.released.delete(id);
          conn.asked.add(id);
          if (msg.push_members !== false) conn.without_members.delete(id); // as `#sub` upgrades
        } else this.#end_refused(conn, id);
        throw e;
      },
    );
  }

  // A refused load leaves nothing in `asked`, a request that stood from an earlier `sub` included
  // (wire rule 8). A connection that does not subscribe the doc then no longer reads it, except at the
  // source that still owes it the push: in `missing_pushes`, and named by a doc it subscribes now.
  /** @param {Connection} conn @param {DocId} id */
  #end_refused(conn, id) {
    conn.asked.delete(id);
    if (conn.subs.has(id)) return;
    conn.without_members.delete(id);
    const owing = this.#named(conn).has(id) ? conn.missing_pushes.get(id) : undefined;
    if (owing === undefined) conn.missing_pushes.delete(id);
    this.#unwant(conn, id, owing);
  }

  // Ends a connection's read of a doc at every source but `except`. The source that counts it need not
  // be the one `#source_of` names now: another can have made the doc, or been added and claimed it,
  // since the first was asked.
  /** @param {Connection} conn @param {DocId} id @param {HubSource} [except] */
  #unwant(conn, id, except) {
    const [kind, key] = split(id);
    for (const s of this.sources) if (s !== except) s.unwant?.(kind, key, conn);
  }

  /** @param {Connection} conn @param {WireMessage} msg an `unsub` */
  #unsub(conn, msg) {
    const { kind, key } = msg;
    const id = id_of(kind, key);
    conn.subs.delete(id);
    conn.asked.delete(id);
    conn.without_members.delete(id);
    conn.released.add(id);
    conn.streams.delete(id);
    conn.missing_pushes.delete(id);
    this.#unwant(conn, id);
    if (conn.missing_pushes.size) this.#drop_unneeded_pushes(conn);
    this.#answer(conn, { type: 'ready', id: msg.id });
  }

  /**
   * @param {Connection} conn
   * @param {WireMessage} msg a `flux` or `unflux`
   * @param {unknown} value undefined takes the mark back
   * @returns {Promise<void> | void}
   */
  #flux(conn, msg, value) {
    const { kind, key } = msg;
    const source = this.#source_of(kind, key);
    const answer = (/** @type {WireError | undefined} */ error = undefined) => this.#answer(conn, { type: 'result', id: msg.id, ...(error ? { error } : {}) });
    try {
      if (!source) throw new Refusal('not_found', `no ${kind} ${key}`);
      const sent = this.#edit(source, conn, kind, key, { field: msg.field, value });
      if (sent) return sent.then(() => answer(), (e) => answer(error_of(e)));
      return answer();
    } catch (e) { return answer(error_of(e)); }
  }

  /**
   * @param {Connection} conn
   * @param {WireMessage} msg a `method`
   * @returns {Promise<void> | void}
   */
  #method(conn, msg) {
    const { kind, key } = msg;
    const source = this.#source_of(kind, key);
    const own = this.#own(conn, source);
    if (own) return this.#refuse(conn, msg, own);
    if (!source) return this.#refuse(conn, msg, { class: 'not_found', why: `no ${kind} ${key}` });
    // The owner commits, and `relay` sends the tx, before this answer (wire rule 10).
    // A stream the action appended to may still be going out in parts: the answer follows the last (rule 20).
    return source.run(msg.name, kind, key, msg.params, { actor: conn.actor, version: msg.version, req: msg.req, client: conn }).then(
      async ({ result, versions, tentative }) => {
        // A connection that closed while the action ran holds nothing: what the run reserved for it ends.
        if (conn.closed) return source.release(conn);
        // The docs the action reserved go to this connection alone, before the answer that names
        // them. A run answered from its `req` record names ones reserved for another connection.
        for (const t of tentative ?? []) {
          const r = source.reserved.get(id_of(t.kind, t.key));
          if (r?.client === conn) this.tentative(source, r);
        }
        if (conn.parts.size) await Promise.all(conn.parts.values());
        this.#answer(conn, { type: 'result', id: msg.id, ...(result === undefined ? {} : { result }), versions });
      },
      (e) => this.#refuse(conn, msg, error_of(e)),
    );
  }

  /**
   * @param {Connection} conn
   * @param {WireMessage} msg a `sub`
   * @param {boolean} downgrade
   * @returns {Promise<void> | void}
   */
  #sub(conn, msg, downgrade) {
    const { kind, key, version } = msg;
    const id = id_of(kind, key);
    const upgrade = msg.push_members !== false && conn.without_members.delete(id);
    conn.released.delete(id);
    // The tab's own request stands until its `unsub`, also when it is refused `not_found` here or
    // the doc goes `gone` later: `relay` pushes the doc when its owner makes it, and `add` serves the
    // request when the doc's source comes later.
    conn.asked.add(id);
    const source = this.#source_of(kind, key);
    if (!source) return this.#refuse(conn, msg, { class: 'not_found', why: `no ${kind} ${key}` });
    const d = source.docs.get(id);
    // This can send a kept membership tx, which then answers this sub with its whole list (`pushed` below).
    if (downgrade && conn.missing_pushes.size) this.#drop_unneeded_pushes(conn);
    if (!d) {
      const r = source.reserved.get(id);
      // The connection a tentative doc is reserved for is answered with it again, a reading source excepted.
      if (r?.client === conn && !conn.reader) {
        this.tentative(source, r, { pushed: false });
        return this.#answer(conn, { type: 'ready', id: msg.id, version: { ver_base: source.ver_base, ver_g: source.ver_g } });
      }
      // A tentative doc lives on one connection: its actor's resume on another ends it, and is answered `gone`.
      if (r && version && r.actor === conn.actor) source.unreserve(kind, key);
      if (!version) return this.#refuse(conn, msg, { class: 'not_found', why: `no ${kind} ${key}` });
      // A resume of a doc its source no longer has: gone, then ready, from the
      // source whose ver_base the resume names when several own the kind.
      const was = this.sources.find((s) => s.ver_base === version.ver_base && s.kinds.has(kind)) ?? source;
      const tx = { type: 'tx', owner: was.owner, ...was.sendable_version(), changes: [{ kind, key, gone: true }] };
      this.#tell(conn, was);
      this.#sent(conn, tx);
      conn.deliver(tx);
      return this.#answer(conn, { type: 'ready', id: msg.id });
    }
    // source.md, *Left out*: a doc with a stream is not served to a source that reads it. The read ends
    // at every source: one asked before this one made the doc can still count the connection.
    if (conn.reader && d.stream) {
      conn.asked.delete(id);
      conn.subs.delete(id);
      conn.missing_pushes.delete(id);
      this.#unwant(conn, id);
      return this.#refuse(conn, msg, { class: 'denied', why: 'a doc with a stream is not served to a reading source' });
    }
    // Rule 19: the offset the tab holds says where the stream goes on for it, when it names this
    // stream and a place in it. Any other, and none, gets the stream from its start.
    const offset = msg.offset;
    if (d.stream && offset && offset.stream === d.stream.id && stream_holds(d.stream, offset.end)) {
      conn.streams.set(id, { stream: offset.stream, end: offset.end });
    } else conn.streams.delete(id);
    const unchanged = version && this.#unchanged(conn, source, d, version);
    // A sub whose doc the connection was sent whole since the sub arrived, as while its source loaded
    // it, at the version its source holds now, is answered without the doc again (rule 5). `held` does
    // not tell: a patch, a change with no body and a send from before the sub write it too, and the
    // tab may have lost what they build on. While the sub is open, `relay` sends the list and the
    // fields with every `data`.
    const h = conn.sent_whole.get(msg.id);
    const pushed = conn.subs.has(id) && !d.stream && h && h.ver_base === source.ver_base && h.ver_g === d.ver_g;
    conn.subs.add(id);
    const groups = new Map([[source, []]]);
    // Rule 6: the list goes out now, and its `ready` after every member a source in another process
    // still owes was answered, so each push it can give arrives first and the tab need not ask.
    const waits = [];
    let at;
    if (unchanged || pushed) {
      at = unchanged ? { ver_base: version.ver_base, ver_g: version.ver_g } : h;
      if (unchanged) {
        this.#tell(conn, source);
        conn.held.set(id, at);
        conn.missing_pushes.delete(id);
      }
      // An upgrade also asks for members when the list is unchanged. A push that answered
      // this sub with the list can still be waiting for its named docs on another open sub.
      if ((upgrade || (pushed && !unchanged)) && !conn.reader) {
        const seen = new Set([id]);
        const names = pushed && !unchanged ? this.#names(conn, id, d) : this.#members(d);
        for (const named of names) this.#gather_pushed(conn, named, { groups, seen, waits });
      }
    } else this.#gather(conn, id, 'sub', { groups, seen: new Set(), waits });
    this.#send_groups(conn, groups);
    at ??= { ver_base: source.ver_base, ver_g: source.ver_g };
    // Rule 20: the answer follows the last part of the doc's stream, so the sub stays a job meanwhile.
    const parts = conn.parts.get(id);
    if (parts) waits.push(parts);
    // It names the version this answer sent the doc whole at.
    // A doc sent with no data names none: the answer confirms nothing the tab holds.
    const ready = { type: 'ready', id: msg.id, ...(unreadable(d) ? {} : { version: at }), ...(unchanged ? { unchanged: true } : {}) };
    const finish = () => {
      this.#answer(conn, ready);
      // Another edit may have ended while this tab was away without changing the owner version.
      // Send the view after ready, when the receiver can apply a bodyless change.
      if (unchanged && !conn.reader && source.docs.get(id)?.fields.flux) this.#send_flux(source, kind, key, [conn]);
    };
    if (!waits.length) return finish();
    return (async () => {
      await Promise.allSettled(waits);
      // What was appended since the last part may have begun another transfer.
      while (conn.parts.has(id)) await conn.parts.get(id);
      if (conn.closed) return;
      // A `tx` of the doc sent meanwhile, `gone` included, ended the version `unchanged` confirms
      // (rule 7). The resume is served again from the load on, and is then answered with the doc or
      // `gone`: a `ready` that named the version of a patch would be wrong too (rule 5).
      if (unchanged && !same(conn.held.get(id), at)) return this.#load(conn, msg, false);
      finish();
    })();
  }

  /**
   * Sends a tentative doc to the connection it is reserved for, whole and marked `tentative`, and
   * subscribes it: `pushed` unless the connection subscribes it already or it answers that connection's own `sub`. A connection of another
   * hub, a closed one, one that unsubscribed the doc, and a reading source (source.md, *Left out*) are sent nothing.
   * @param {HubSource} source
   * @param {Reservation} r
   * @param {{pushed?: boolean}} [options]
   */
  tentative(source, r, { pushed = true } = {}) {
    const conn = /** @type {Connection} */ (r.client);
    const id = id_of(r.kind, r.key);
    if (!this.conns.has(conn) || conn.closed || conn.reader || (pushed && conn.released.has(id))) return;
    const version = source.sendable_version();
    const c = this.#with_fields(/** @type {TxChange} */ ({ kind: r.kind, key: r.key, data: r.data }), { fields: {} });
    c.tentative = true;
    // A doc the connection subscribes already is no push: a restarted owner sends it again as its own.
    if (pushed && !conn.subs.has(id)) c.pushed = true;
    const tx = { type: 'tx', owner: source.owner, ...version, changes: [c] };
    conn.subs.add(id);
    this.#sent(conn, tx);
    conn.deliver(tx);
  }

  // Unchanged only for exactly a version of this run at or after the doc's
  // last change (rule 7). It answers for the doc alone, never for a member,
  // and never for a doc this connection was sent at another version.
  /**
   * @param {Connection} conn
   * @param {HubSource} source
   * @param {DocRecord} d
   * @param {Version} version
   * @returns {boolean}
   */
  #unchanged(conn, source, d, version) {
    if (version.ver_base !== source.ver_base || version.ver_g > source.ver_g || version.ver_g < d.ver_g) return false;
    // Nor for a doc its source is reading again: the tab dropped `deriving` with its connection.
    if (d.deriving) return false;
    // Nor for a doc its source cannot read: it confirms nothing.
    if (unreadable(d)) return false;
    // Nor for a stream the tab holds less of than its source has (rule 19).
    if (d.stream && conn.streams.get(id_of(d.kind, d.key))?.end !== stream_end(d.stream)) return false;
    const h = conn.held.get(id_of(d.kind, d.key));
    return !h || (h.ver_base === version.ver_base && h.ver_g === version.ver_g);
  }

  // A doc sent whole carries all four fields, `null` for each one unset: a tab
  // keeps a field no change carries, so one it holds from before it lost the doc
  // or the connection would outlive the source's clearing it. A field the
  // change already carries stays.
  /**
   * @param {TxChange} c
   * @param {Pick<DocRecord, 'fields' | 'deriving'>} d
   * @returns {TxChange}
   */
  #with_fields(c, d) {
    for (const f of DOC_FIELDS) if (!(f in c)) c[f] = field_of(d, f);
    // A doc its source is reading again says so each time it is sent whole.
    if (d.deriving) c.deriving = true;
    return c;
  }

  // A doc sent whole carries its stream (rule 19): from where this connection was sent it, when that
  // is a place in the stream the source has now, and from the stream's start otherwise. One part
  // at most: `#send_groups` starts the transfer of what `more` says is left.
  /** @param {Connection} conn @param {TxChange} c @param {DocRecord} d @returns {TxChange} */
  #with_stream(conn, c, d) {
    const id = id_of(d.kind, d.key);
    if (!d.stream) return c;
    const sent = conn.streams.get(id);
    const from = sent && sent.stream === d.stream.id && stream_holds(d.stream, sent.end) ? sent.end : d.stream.at;
    c.append = stream_part(d.stream, from, this);
    return c;
  }

  // Sends the rest of a doc's stream to this connection, one part a `tx` (rule 20), each after the
  // transport has room or, with none to ask, after a turn in which other messages go out. It reads
  // the source anew for each part, so what was appended meanwhile is in it, and ends with the part
  // that reaches the stream's end, at an `unsub`, or when the connection closes. The entry in
  // `conn.parts` ends in the step that finds nothing left: `relay` leaves an append to it until then.
  /** @param {Connection} conn @param {DocId} id */
  #send_parts(conn, id) {
    if (conn.parts.has(id)) return;
    const [kind, key] = split(id);
    // What is left to send now, or null.
    const left = () => {
      if (conn.closed || conn.reader || !conn.subs.has(id)) return null;
      const source = this.#source_of(kind, key);
      const d = source?.docs.get(id);
      const stream = d?.stream;
      const sent = conn.streams.get(id);
      return stream && sent && sent.stream === stream.id && sent.end !== stream_end(stream) ? { source, d, stream, from: sent.end } : null;
    };
    const run = (async () => {
      try {
        // In a promise's turn, so the entry below is set before anything here can end it.
        await null;
        do {
          await conn.drained_fn?.();
          const rest = left();
          if (!rest) return;
          const { source, d, stream, from } = rest;
          // A part can go at a newer version than the one before it, so it says again that the source is
          // reading the doc again: the tab ends `deriving` on a change without the mark.
          const tx = { type: 'tx', owner: source.owner, ver_base: source.ver_base, ver_g: source.ver_g,
            changes: [{ kind, key, append: stream_part(stream, from, this), ...(d.deriving ? { deriving: true } : {}) }] };
          this.#sent(conn, tx);
          conn.deliver(tx);
        } while (left());
      } finally { conn.parts.delete(id); }
    })().catch((e) => console.error('gad hub:', e));
    conn.parts.set(id, run);
    this.#track(run);
  }

  // The changes that bring a doc to this connection, grouped by owner: the doc
  // whole (`#with_fields`, `#with_stream`), then its members and the referents of its pushed
  // relations, each marked `pushed` and subscribed. One no source has adds nothing: `relay` pushes it
  // when its owner makes it, as it does a doc the tab asked for itself, and `add` when its source comes.
  // `waits` collects the answers such a source still owes for what is gathered.
  // Nothing is gathered for a closed connection, which a send on the way here can leave: `want`
  // would count it among a doc's readers again, with nothing left to release it.
  /**
   * @param {Connection} conn
   * @param {DocId} id
   * @param {'sub' | 'pushed'} how
   * @param {Walk} walk
   */
  #gather(conn, id, how, walk) {
    const { groups, seen, waits } = walk;
    if (conn.closed || seen.has(id)) return;
    seen.add(id);
    const [kind, key] = split(id);
    const source = this.#source_of(kind, key);
    if (source === conn.reader) return;
    let d = source?.docs.get(id);
    // Source rule 7: a hub subscribes each doc its tabs are owed with a `sub` of its own. A source
    // in another process is told here that this connection is owed the doc, held or not.
    if (how === 'pushed') {
      const asked = source?.want?.(kind, key, conn);
      // A stale record is not held yet: it is pushed once its source has answered for it.
      if (source?.stale?.(id)) d = undefined;
      if (!d && source?.want) conn.missing_pushes.set(id, source);
      if (!d && typeof asked?.then === 'function') waits.push(asked);
    }
    // A reading source is sent no doc with a stream (source.md, *Left out*).
    if (!d || (conn.reader && d.stream)) return;
    // One its source cannot read goes with its fields and no body. The tab may have dropped the data it
    // was sent before, so none of that counts any more, and the doc goes whole once it is confirmed.
    if (unreadable(d)) conn.held.set(id, NO_DATA);
    /** @type {TxChange} */
    const c = { kind, key, ...(unreadable(d) ? {} : { data: d.data }) };
    if (d.members) c.members = d.members;
    this.#with_fields(c, d);
    if (!unreadable(d)) this.#with_stream(conn, c, d);
    if (how === 'pushed') c.pushed = true;
    if (!groups.has(source)) groups.set(source, []);
    groups.get(source).push(c);
    // Source rule 23: nothing a doc names is pushed to a source that reads it.
    if (!conn.reader) for (const named of this.#names(conn, id, d)) this.#gather_pushed(conn, named, walk);
  }

  // A member or a pushed referent: gathered only when the connection neither
  // subscribes it nor released it, so no doc is sent twice or pushed back.
  /**
   * @param {Connection} conn
   * @param {DocId} id
   * @param {Walk} walk
   */
  #gather_pushed(conn, id, walk) {
    if (!conn.subs.has(id) && !conn.released.has(id)) this.#gather(conn, id, 'pushed', walk);
  }

  // The ids of the referents of a doc's pushed relations.
  /** @param {DocRecord} d @returns {Generator<DocId>} */
  *#referents(d) {
    yield* /** @type {Generator<DocId>} */ (referents(this.relations[d.kind] ?? {}, d.data));
  }

  // The ids a doc names: its members, then the referents of its pushed relations.
  /** @param {Connection} conn @param {DocId} id @param {DocRecord} d @returns {Generator<DocId>} */
  *#names(conn, id, d) {
    if (!conn.without_members.has(id)) yield* this.#members(d);
    yield* this.#referents(d);
  }

  /** @param {{members?: Ref[] | null}} d @returns {Generator<DocId>} */
  *#members(d) {
    for (const m of d.members ?? []) yield id_of(m.kind, m.key);
  }

  // The ids named by the docs this connection subscribes, as its sources have them now.
  /** @param {Connection} conn @returns {Set<DocId>} */
  #named(conn) {
    /** @type {Set<DocId>} */
    const ids = new Set();
    for (const sub of conn.subs) {
      const [kind, key] = split(sub);
      const d = this.#source_of(kind, key)?.docs.get(sub);
      if (d) for (const id of this.#names(conn, sub, d)) ids.add(id);
    }
    return ids;
  }

  // After a downgrade, an `unsub` or a change of what a subscribed doc names, a missing member can
  // still be owed by another list, a pushed relation or the tab's own sub (including one whose load
  // is still open: `#load` releases it when that is refused). Only release the others.
  /** @param {Connection} conn */
  #drop_unneeded_pushes(conn) {
    const named = this.#named(conn);
    for (const id of conn.missing_pushes.keys()) {
      if (named.has(id) || conn.asked.has(id) || conn.turns.has(turn_key('sub', id))) continue;
      conn.missing_pushes.delete(id);
      this.#unwant(conn, id);
    }
    // An explicit read can still want the row, independently of this list's delivery.
    for (const source of this.sources) source.reconsider?.(conn);
  }

  // One tx per owner, in reverse discovery order: a pushed doc goes before the
  // doc that names it, and the subscribed or committing owner's tx last. An
  // owner met twice in a chain has one tx, so this order is not a promise.
  /** @param {Connection} conn @param {Map<HubSource, TxChange[]>} groups */
  #send_groups(conn, groups) {
    // A source can send a copy to a connection it does not count, as one that answers another's
    // `sub` of a doc this connection had from elsewhere. Count it, so that the other's `unsub` does
    // not end the changes of what it shows. Before any send: a send can close the connection.
    if (!conn.closed) for (const [s, changes] of groups) {
      for (const c of changes) if (!c.gone) s.want?.(c.kind, c.key, conn);
    }
    for (const [s, changes] of [...groups].reverse()) {
      if (!changes.length) continue;
      /** @type {TxMessage} */
      const tx = { type: 'tx', owner: s.owner, ver_base: s.ver_base, ver_g: s.ver_g, changes };
      this.#tell(conn, s);
      tx.changes = changes.map((c) => this.#others_flux(conn, s, c));
      this.#sent(conn, tx);
      conn.deliver(tx);
      for (const c of changes) if (c.append?.more) this.#send_parts(conn, id_of(c.kind, c.key));
    }
  }

  // One mark per field crosses the source hop. Keep the others here so ending one edit
  // reveals the previous one, and each writer can see the newest edit besides its own.
  /**
   * @param {HubSource} source
   * @param {Connection} conn
   * @param {Kind} kind
   * @param {Key} key
   * @param {{field: Field, value: unknown}} mark `value` undefined takes the mark back
   */
  #edit(source, conn, kind, key, { field, value }) {
    const id = id_of(kind, key);
    const f = flux_key(id, field);
    const before = this.#edits_of(f);
    const others = this.#edits_elsewhere(source, id, f);
    const previous = newest_first({ own: before, others })[0];
    const edits = before.filter((e) => e.conn !== conn);
    const own = before.find((e) => e.conn === conn);
    const left_by_closed = (/** @type {Edit['mark']} */ mark) => (/** @type {Edit} */ e) => e.conn.closed && !e.moved && same(e.mark, mark);
    // A tab can resend its edit here before its connection to another hub closes. The edit it left
    // there, one for each resent, is over once that has closed.
    const left_there = own && !own.settled && !conn.closed ? others.find(left_by_closed(own.mark)) : undefined;
    /** @type {Edit | undefined} */
    let elsewhere;
    if (value !== undefined) {
      const mark = { by: conn.actor, value };
      // A reconnect resends the standing edit before subscribing, and it replaces one closed connection's
      // in place, on whichever hub that is (rule 22). A connection with an edit here already is no
      // reconnect: what it sends is newer, and a closed connection's edit is left to its own reconnect.
      const old = own ? -1 : edits.findIndex(left_by_closed(mark));
      if (old >= 0) edits[old] = { ...edits[old], conn, settled: true, took: undefined };
      else {
        elsewhere = own ? undefined : newest_first({ own: [], others }).find(left_by_closed(mark));
        if (elsewhere) put_back(edits, { ...elsewhere, conn, settled: true, took: elsewhere });
        else {
          const settled = own !== undefined && (own.settled === true || left_there !== undefined || !same(own.mark, mark));
          edits.unshift({ conn, mark, serial: ++last_edit, settled });
        }
      }
    }
    const taken = left_there ?? elsewhere;
    const others_left = others.filter((e) => e !== taken);
    // The owner holds the newest edit of every hub: withdrawing an older one, on this hub or below
    // another hub's, leaves its mark alone.
    const standing = newest_first({ own: edits, others: others_left })[0];
    const sent = standing && standing === previous ? undefined
      : source.flux(kind, key, field, { value: standing?.mark.value, actor: standing?.mark.by ?? conn.actor });
    // Only now: a source that throws leaves every edit as it was.
    if (taken) taken.moved = true;
    if (left_there) Object.assign(own, { settled: true, took: left_there });
    const mine = edits.find((e) => e.conn === conn);
    // Filter the owner's tx before the result arrives.
    if (edits.length) this.fluxers.set(f, edits); else this.fluxers.delete(f);
    const accepted = () => {
      if (!same(previous?.mark, standing?.mark)) return;
      // The owner committed nothing. Only the writers of the old and the new newest edit, on any hub,
      // can see a difference.
      const [was, now] = [newest_first({ own: before, others }), newest_first({ own: edits, others: others_left })];
      const writers = new Set([was[0], now[0]].flatMap((e) => (e ? [e.conn] : [])));
      for (const c of writers) if (!same(other_edit(was, c), other_edit(now, c))) c.hub.#send_flux(source, kind, key, [c]);
    };
    if (sent) {
      const left = conn.closed; // whether `#left` sends this: a tab's own request comes while it is open
      const request = { f, serial: ++last_edit, before, edits, left, held: previous, latest: standing };
      this.unanswered.add(request);
      return sent.then(() => {
        if (mine) mine.took = undefined;
        this.#answered(source, request, true);
        accepted();
      }, (error) => {
        this.#refused_edit(source, conn, f, request);
        this.#unmake_edit(source, conn, request);
        this.#answered(source, request, false);
        throw error;
      });
    }
    if (mine) mine.took = undefined;
    if (!conn.closed) source.commit_pending(); // #left commits the closed tab's fields together
    accepted();
  }

  // Takes a refused request's edit back out of `fluxers`. Only what that request did is undone: the
  // other edits, those of closed connections included, stand until their `#left`, and so does one it
  // took over from another hub.
  /**
   * @param {HubSource} source
   * @param {Connection} conn
   * @param {string} f a key of `fluxers`
   * @param {FluxRequest} request
   */
  #refused_edit(source, conn, f, { before, edits, left }) {
    const here = this.#edits_of(f);
    const mine = edits.find((e) => e.conn === conn);
    if (!mine && (left || here.some((e) => e.conn === conn))) return;
    const [id, field] = flux_key_parts(f);
    const [kind, key] = split(id);
    const requested = this.#requested_edits(source, f);
    const view = (/** @type {Edit[]} */ own) => ({ standing: newest_first({ own, others: this.#edits_elsewhere(source, id, f) }), requested });
    // An edit replaced or taken back since stands no more, and nothing is put back for it. A writer can
    // still be shown its mark, sent while it stood: the owner commits nothing that would end that view.
    const stands = !mine || here.includes(mine);
    const was = view(stands ? here : [...here, mine]);
    if (stands) {
      const current = here.filter((e) => e !== mine);
      if (current.length) this.fluxers.set(f, current); else this.fluxers.delete(f);
      // Once another hub took this edit over, the one before it is left to the edit there (`#unmake_edit`).
      const prior = mine?.moved ? undefined : prior_edit(conn, { before, edits });
      if (prior) prior.conn.hub.#restore_edit(f, prior);
    }
    const now = view(this.#edits_of(f));
    // The owner committed nothing, so only a writer, on any hub, can be shown another mark than before.
    const mark = source.docs.get(id)?.fields.flux?.[field];
    const writers = new Set([...was.standing, ...now.standing, ...requested].map((e) => e.conn));
    for (const c of writers) {
      if (!same(mark_shown(c, mark, was), mark_shown(c, mark, now))) c.hub.#send_flux(source, kind, key, [c]);
    }
  }

  // Has an edit made on this hub stand again, once the one that replaced it or took it over is refused.
  /** @param {string} f a key of `fluxers` @param {Edit} edit */
  #restore_edit(f, edit) {
    edit.moved = false;
    const edits = [...this.#edits_of(f)];
    if (!edits.includes(edit)) put_back(edits, edit);
    this.fluxers.set(f, edits);
    // Its delay may have passed, or its close not listed the field, while the other held its place.
    if (edit.conn.closed) setTimeout(() => this.#left(edit.conn, [f]), this.leaving_ms).unref?.();
  }

  // Ends an answered request, and has the owner hold the newest standing edit once no request of the
  // field is open. The answer says which mark the owner holds: `latest` when it accepted, `held` when
  // it refused. A refusal can have changed which edit is the newest since the last request went out,
  // and an edit below an open request's ends without a word to the owner. While requests are open the
  // mark held is only passed on to them, as what is sent now would undo what the later ones ask.
  // The owner takes requests in order, so the ones before an accepted one no longer change its mark.
  // What is sent here is itself a request in `unanswered`: its doc can be removed and made again before
  // the owner takes it, and a mark the owner then accepts is taken back.
  /**
   * @param {HubSource} source
   * @param {FluxRequest} request
   * @param {boolean} accepted
   */
  #answered(source, request, accepted) {
    const { f, latest } = request;
    const open = this.#open_flux(source, f);
    const at = open.indexOf(request);
    this.unanswered.delete(request);
    const held = accepted ? latest : request.held;
    if (accepted) for (const earlier of open.slice(0, at)) earlier.held = earlier.latest = held;
    if (at + 1 < open.length) open[at + 1].held = held;
    if (open.length > 1) return;
    const [id, field] = flux_key_parts(f);
    const newest = newest_first({ own: this.#edits_of(f), others: this.#edits_elsewhere(source, id, f) })[0];
    // What the owner holds needs no word, nor does what it just refused. A reconnect that takes an
    // edit over in place makes a new edit with the same mark.
    if (newest?.mark === held?.mark || newest?.mark === latest?.mark) return;
    const [kind, key] = split(id);
    try {
      // Without a newest edit, the mark of `held` is taken back: the two differ.
      const sent = source.flux(kind, key, field, { value: newest?.mark.value, actor: (newest ?? held).mark.by });
      if (sent) {
        /** @type {FluxRequest} */
        const again = { f, serial: ++last_edit, before: [], edits: [], left: false, held, latest: newest };
        this.unanswered.add(again);
        // A source that refuses this too keeps what it holds, unless the newest edit has changed since.
        sent.then(() => this.#answered(source, again, true), () => this.#answered(source, again, false));
      }
      source.commit_pending();
    } catch (e) { console.error('gad hub:', e); }
  }

  // A refused request is undone in the later unanswered requests of its field too, so that refusing
  // one of those restores no mark the owner never accepted: the refused edit is taken out, and the
  // one it replaced or withdrew is put back. That can change which edit is the newest after the later
  // requests went out: `#answered` tells the owner when the last of them is answered. An edit on another
  // hub that took the refused one over has the one before it to put back instead.
  /**
   * @param {HubSource} source
   * @param {Connection} conn
   * @param {FluxRequest} refused still in `unanswered`
   */
  #unmake_edit(source, conn, refused) {
    const { f, before, edits, left } = refused;
    const mine = edits.find((e) => e.conn === conn);
    if (!mine && left) return; // `#refused_edit` puts back no edit that `#left` withdrew
    const prior = prior_edit(conn, { before, edits });
    const all = [...this.unanswered];
    for (const request of all.slice(all.indexOf(refused) + 1)) {
      if (request.f !== f) continue;
      for (const list of [request.before, request.edits]) {
        if (mine) {
          const at = list.indexOf(mine);
          if (at < 0) continue;
          list.splice(at, 1);
        }
        // Where the connection has a newer edit, that one has replaced it.
        if (prior && !list.includes(prior) && !list.some((e) => e.conn === conn)) put_back(list, prior);
      }
    }
    if (!mine?.moved) return;
    for (const hub of source.hubs) {
      for (const request of hub.unanswered) for (const e of request.edits) if (e.took === mine) e.took = prior;
    }
  }

  // A removed doc keeps no mark at its source, so none of its edits stands here, nor is one restored
  // when a request made before the removal is refused. The owner takes a request still open here after
  // the removal, and can accept it on the doc made again. So its `latest` is kept: `#answered` then
  // finds that mark held with no edit behind it, and takes it back.
  /** @param {DocId} id */
  #forget_edits(id) {
    for (const f of this.fluxers.keys()) if (flux_key_parts(f)[0] === id) this.fluxers.delete(f);
    for (const request of this.unanswered) {
      if (flux_key_parts(request.f)[0] !== id) continue;
      request.before.length = 0;
      request.held = undefined;
    }
  }

  // This hub's standing edits of a field, newest first.
  /** @param {string} f a key of `fluxers` @returns {Edit[]} */
  #edits_of(f) { return this.fluxers.get(f) ?? []; }

  // The standing edits of a field on the other hubs of `source`, as after an upgrade in one process.
  // A removed doc has none: its mark can only be taken back.
  /** @param {HubSource} source @param {DocId} id @param {string} f a key of `fluxers` @returns {Edit[]} */
  #edits_elsewhere(source, id, f) {
    if (!source.docs.has(id)) return [];
    return [...source.hubs].flatMap((hub) => (hub === this ? [] : hub.#edits_of(f))).filter((e) => !e.moved);
  }

  // Unanswered flux requests of a field on every hub of `source`, in send order.
  /** @param {HubSource} source @param {string} f a key of `fluxers` @returns {FluxRequest[]} */
  #open_flux(source, f) {
    const hubs = new Set([...source.hubs, this]); // this one too once it is detached
    return [...hubs].flatMap((hub) => [...hub.unanswered].filter((r) => r.f === f)).sort((a, b) => a.serial - b.serial);
  }

  // The edits that the unanswered requests of a field name, on every hub of `source`. An edit replaced
  // or withdrawn stands no more, but the owner can hold its mark until they are answered.
  /** @param {HubSource} source @param {string} f a key of `fluxers` @returns {Edit[]} */
  #requested_edits(source, f) {
    return this.#open_flux(source, f).flatMap((r) => [...r.before, r.held, r.latest]).filter((e) => e !== undefined);
  }

  // Sends connections their view of a doc's marks when the owner committed nothing. It goes at the
  // version the connection was sent the doc at, where a tab replaces the marks alone (wire rule 2): a
  // higher one would end its `deriving`, and move it past the data it holds while the source has yet to
  // answer for the doc (`stale`). A connection that holds none of this run is sent the doc whole later.
  /** @param {HubSource} source @param {Kind} kind @param {Key} key @param {Connection[]} connections */
  #send_flux(source, kind, key, connections) {
    const id = id_of(kind, key);
    const d = source.docs.get(id);
    if (!d) return;
    for (const conn of connections) {
      const h = conn.held.get(id);
      if (conn.closed || conn.reader === source || !conn.subs.has(id) || h?.ver_base !== source.ver_base) continue;
      const change = this.#others_flux(conn, source, { kind, key, flux: d.fields.flux ?? null });
      this.#tell(conn, source);
      conn.deliver({ type: 'tx', owner: source.owner, ver_base: h.ver_base, ver_g: h.ver_g, changes: [change] });
    }
  }

  // The owner's mark of a field is the newest edit of every hub on the source, and goes to each
  // connection but its writer, who is shown the newest edit besides its own (`mark_shown`), on
  // whichever hub that is.
  /** @param {Connection} conn @param {HubSource} source @param {TxChange} c @returns {TxChange} */
  #others_flux(conn, source, c) {
    if (!c.flux) return c;
    const id = id_of(c.kind, c.key);
    const flux = { ...c.flux };
    for (const field of Object.keys(flux)) {
      const f = flux_key(id, /** @type {Field} */ (field));
      const standing = newest_first({ own: this.#edits_of(f), others: this.#edits_elsewhere(source, id, f) });
      const mark = mark_shown(conn, flux[field], { standing, requested: this.#requested_edits(source, f) });
      if (mark) flux[field] = mark; else delete flux[field];
    }
    return { ...c, flux: Object.keys(flux).length ? flux : null };
  }

  /** @param {Connection} conn @param {TxMessage} tx */
  #sent(conn, tx) {
    for (const c of tx.changes) {
      const id = id_of(c.kind, c.key);
      // Any send but `gone` pays an owed push, also a bodyless one of a doc its source cannot read.
      if (!c.gone) conn.missing_pushes.delete(id);
      if ('data' in c && !c.append) conn.streams.delete(id);
      if (c.append) conn.streams.set(id, { stream: c.append.stream, end: c.append.end });
      if (c.pushed) conn.subs.add(id);
      if ('data' in c) for (const [sub, doc] of conn.open_subs) if (doc === id) conn.sent_whole.set(sub, { ver_base: tx.ver_base, ver_g: tx.ver_g });
      if (c.gone || 'not_live' in c) conn.marked.delete(id);
      if (c.gone) { conn.held.delete(id); conn.subs.delete(id); conn.streams.delete(id); continue; }
      // A change with no body moves the version of data sent before, of the same run. It brings none itself.
      const has_data = 'data' in c || 'patch' in c || c.append !== undefined || conn.held.get(id)?.ver_base === tx.ver_base;
      conn.held.set(id, has_data ? { ver_base: tx.ver_base, ver_g: tx.ver_g } : NO_DATA);
    }
  }

  // A tab drops a second change of a doc at one `ver_g` (wire rule 2), so a doc a tx changes more
  // than once goes as one change: whole, as its source holds it after the tx, or `gone`.
  /** @param {HubSource} source @param {TxChange[]} changes @returns {TxChange[]} */
  #one_per_doc(source, changes) {
    /** @type {Map<DocId, TxChange>} */
    const out = new Map();
    for (const ch of changes) {
      const id = id_of(ch.kind, ch.key);
      const before = out.get(id);
      if (!before) { out.set(id, ch); continue; }
      const { kind, key } = ch;
      const d = source.docs.get(id);
      /** @type {TxChange} */
      let c = { kind, key, gone: true };
      if (d) {
        c = this.#with_fields(/** @type {TxChange} */ ({ kind, key, ...(d.data === undefined ? {} : { data: d.data }) }), d);
        if (d.members) c.members = d.members;
      }
      const by = ch.by ?? before.by;
      out.set(id, by === undefined ? c : { ...c, by });
    }
    return [...out.values()];
  }

  /**
   * Sends a source's committed transaction to every connection, cut down to
   * the docs it subscribes. Two more kinds of doc are gathered as pushed docs,
   * this owner's in this tx and another owner's in its own tx first:
   * - a doc this tx made or changed that the connection neither subscribes nor
   *   released, when a doc it subscribes names it. That is a named doc no
   *   source had, or one that went `gone`, once its owner makes it. It is also
   *   a named doc the connection was never sent, its list having been resumed
   *   `unchanged`: that one is pushed whole when it changes.
   * - a doc this tx made that the tab asked for itself (`conn.asked`) and the
   *   connection does not subscribe: its `sub` was answered `not_found`, or
   *   the doc went `gone` since.
   * - the members and pushed referents a change here names.
   * A `gone` of a doc another source holds is not passed on: a connection that subscribes the doc
   * keeps it, and is sent the holder's, or its `not_live` when it cannot read the doc (`#gather_holder`).
   * A change with no body goes as the whole doc to a connection that holds the doc at a version of
   * another source or run, whose data it would otherwise pass for this one's. A change with `data`
   * goes whole to a connection that holds another source's version or none, or was told a `not_live`
   * beside the version it holds: a tab keeps a field no change carries. Of a doc `source` cannot
   * read, only its `not_live` goes, at the version the connection holds (`unread`): at the version of
   * the change, the tab would drop the doc sent whole there once it is confirmed (wire rule 2).
   * A change's `append` is cut to one part for the connection, and the rest
   * follows in parts (wire rule 20). A doc the tx changes more than once goes
   * as one change (`#one_per_doc`).
   * @param {HubSource} source
   * @param {TxMessage} tx
   * @param {Connection[]} [connections] those a source sends what it kept from them or owes them. A
   *   removal among it was relayed to every connection before. Without them, the tx is a new one.
   */
  relay(source, tx, connections) {
    this.#follow_views(source, tx.changes);
    // Before `#one_per_doc`, which sends a doc removed and made anew in one tx without its `gone`.
    // Only for a new tx: an edit made since a removal was first relayed is one of the doc made again.
    if (!connections) for (const ch of tx.changes) {
      const id = id_of(ch.kind, ch.key);
      if (ch.gone && !this.#holder_beside(source, id)) this.#forget_edits(id);
    }
    tx = { ...tx, changes: this.#one_per_doc(source, tx.changes) };
    const by = new Map(tx.changes.filter((ch) => 'by' in ch).map((ch) => [id_of(ch.kind, ch.key), ch.by]));
    const out = [];
    for (const conn of connections ?? [...this.conns]) {
      if (conn.closed || conn.quiet || conn.reader === source) continue;
      // A connection waiting for an earlier tx receives later changes in that same delivery.
      if (source.defer?.(conn, tx)) continue;
      const waits = [];
      const changes = [];
      /** @type {Set<DocId>} */
      const seen = new Set();
      const held_elsewhere = [];
      /** @type {[HubSource, TxChange][]} */
      const unread = [];
      for (const ch of tx.changes) {
        const id = id_of(ch.kind, ch.key);
        if (!conn.subs.has(id)) continue;
        if (ch.gone && this.#stays(conn, source, id)) { held_elsewhere.push(id); continue; }
        const d = source.docs.get(id);
        // A doc that gained a stream leaves a reading source, which may not hold one (source.md, *Left out*).
        const c = conn.reader && d?.stream ? { kind: ch.kind, key: ch.key, gone: true, ...('by' in ch ? { by: ch.by } : {}) } : { ...ch };
        // A patch goes out on the version the connection holds, else as the whole doc. A whole doc
        // is always enough: `patch` is an optimisation, to remove if it ever complicates things.
        const h = conn.held.get(id);
        const bodyless = !('data' in c) && !('patch' in c) && !c.gone;
        if (bodyless && unreadable(d)) {
          if (c.not_live) unread.push([source, c]);
          continue;
        }
        const marked = conn.marked.has(id);
        if ('patch' in c && !marked && h && h.ver_base === tx.ver_base && h.ver_g >= c.base) c.base = h.ver_g;
        else if ('patch' in c) { delete c.patch; delete c.base; c.data = d.data; this.#with_fields(c, d); }
        else if (bodyless && h && h.ver_base !== tx.ver_base) {
          c.data = d.data;
          if (d.members) c.members = d.members;
          this.#with_fields(c, d);
        }
        // Fields the tab holds from another source, or from none, do not describe this data.
        else if ('data' in c && d && (marked || !h || h === NO_DATA || this.#sent_by_other(source, h))) {
          if (d.members) c.members = d.members;
          this.#with_fields(c, d);
        }
        // An append goes out from where this connection was sent the stream (rule 19). While its
        // parts are still going out they bring these items too, so the append is left to them; a
        // connection that was sent another place, or none, gets the doc whole.
        const sent = conn.streams.get(id);
        if (c.append && !('data' in c) && conn.parts.has(id)) delete c.append;
        else if (c.append && !('data' in c) && !(sent && sent.stream === c.append.stream && sent.end === c.append.at)) { c.data = d.data; this.#with_fields(c, d); }
        if ('data' in c) { delete c.append; this.#with_stream(conn, c, d); }
        else if (c.append) c.append = stream_part(d.stream, sent.end, this);
        seen.add(id);
        // Nothing is left of a change that was only an append its parts will bring.
        if (Object.keys(c).some((f) => f !== 'kind' && f !== 'key' && f !== 'by')) changes.push(c);
      }
      const direct = changes.length;
      const groups = new Map([[source, changes]]);
      for (const id of held_elsewhere) this.#gather_holder(conn, id, { groups, seen, waits, unread });
      let named = null; // what this connection's subscribed docs name, worked out when first needed
      for (const ch of tx.changes) {
        const id = id_of(ch.kind, ch.key);
        if (ch.gone || conn.subs.has(id) || conn.released.has(id)) continue;
        if (conn.asked.has(id) || (!conn.reader && (named ??= this.#named(conn)).has(id))) this.#gather(conn, id, 'pushed', { groups, seen, waits });
      }
      for (const c of changes.slice(0, direct)) {
        if (c.gone || conn.reader) continue;
        const parent = id_of(c.kind, c.key);
        if (!conn.without_members.has(parent)) {
          for (const member of this.#members(c)) this.#gather_pushed(conn, member, { groups, seen, waits });
        }
        const d = source.docs.get(parent);
        if (d) for (const id of this.#referents(d)) this.#gather_pushed(conn, id, { groups, seen, waits });
      }
      // While a `sub` of the doc is open, its data goes with the list and the fields: the tab may have lost
      // a change of those before this tx, and would drop the doc sent again at this version (wire rule 2).
      // The list is no change here, so it pushes no member: the answer to the sub does.
      if (conn.open_subs.size) {
        const open = new Set(conn.open_subs.values());
        for (const c of changes.slice(0, direct)) {
          const id = id_of(c.kind, c.key);
          if (!('data' in c) || !open.has(id)) continue;
          const d = source.docs.get(id);
          if (d.members) c.members = d.members;
          this.#with_fields(c, d);
        }
      }
      // A doc this tx made or changed and a change here names keeps the tx's `by`.
      for (const c of changes.slice(direct)) if (by.has(id_of(c.kind, c.key))) c.by = by.get(id_of(c.kind, c.key));
      if (waits.length && source.defer?.(conn, tx, waits)) continue;
      out.push([conn, groups, unread]);
    }
    // A send can close its connection. `close` then puts off the release, which can commit, until the
    // others here have this tx.
    const outer = this.relaying;
    this.relaying = true;
    try {
      for (const [conn, groups, unread] of out) {
        for (const [s, c] of unread) this.unread(s, c, conn);
        if (!conn.closed) this.#send_groups(conn, groups);
      }
    } finally { this.relaying = outer; }
    // A doc removed, or whose members or data changed, may no longer name one still missing. After
    // every send: a release can make a source relay what it kept.
    if (!tx.changes.some((ch) => ch.gone || 'members' in ch || 'data' in ch || 'patch' in ch)) return;
    for (const [conn] of out) if (!conn.closed && conn.missing_pushes.size) this.#drop_unneeded_pushes(conn);
  }
}

// A doc with no data, or one a source in another process answered a resume of as unreadable: what
// is held of it is not the source's word, and goes to nobody (wire rule 5).
/** @param {DocRecord} d */
function unreadable(d) { return d.data === undefined || d.unread === true; }

/** @param {unknown} e @returns {WireError} */
function error_of(e) {
  if (e instanceof Refusal) return { class: e.class, why: e.why };
  return { class: 'internal', why: String(/** @type {{message?: unknown} | null | undefined} */ (e)?.message || e) };
}
