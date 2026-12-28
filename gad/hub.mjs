// Gad's hub: the server half of the wire protocol (protocol/wire.md). `Hub` answers its connections and
// sends each the sources' transactions, cut down to what it subscribes. A source is a `Source`
// (gad/memory-source.mjs) in this process, exported here, or a `RemoteSource` (gad/hub-source.mjs) in another.
// guide/stack.html shows where the hub and its sources sit among Gad's parts;
// guide/03-source-hub-link.html and guide/05-two-tabs.html show them running.
//
// @tt-about memory-hub
import { ERROR_CLASSES, pushed_referent_ids, UPDATING_AFTER_MS } from './wire.mjs';
import { DOC_FIELDS, field_of, id_of, Refusal, same, split, stream_end } from './hub-common.mjs';
import { FluxLedger, flux_key_parts } from './hub-flux.mjs';

export { DOC_FIELDS, Refusal };
export { Source } from './memory-source.mjs';

/**
 * @import {Actor, DocId, DocRecord, HubSource, Key, Kind, OwnerVersion, Ref, RequestId, Reservation, Stream, StreamPart,
 *   TxChange, TxMessage, Version, WireError, WireMessage} from './hub-common.mjs'
 */

/** @typedef {Record<string, Record<string, {kind: Kind, many?: boolean, push?: boolean}>>} Relations By naming kind and field. */
/**
 * @typedef {object} HubOptions
 * @property {string} ver_base
 * @property {string} [build] what `welcome` names when the connection has no `build` of its own
 * @property {HubSource[]} [sources]
 * @property {Relations} [relations] maps each kind to the declarations returned by `relations_of(Kind)`
 * @property {boolean} [auto] starts what arrives on a macrotask, for live use, where tests call `flush()` themselves
 * @property {number} [working_ms] how long a request is open before each `working` (wire rule 18)
 * @property {number} [part_bytes] the most of a stream one `tx` carries, as bytes of JSON (wire rule 20)
 * @property {number} [part_items] the same, as items
 * @property {number} [max_buffered] a transport that holds more bytes unsent after a send is closed with 1013
 * @property {number} [leaving_ms] how long after its close a connection's presence and edits end, so that a tab that
 *   reconnects within it changes no doc's `viewers` or `flux`
 */
/**
 * @typedef {object} ConnectOptions
 * @property {Actor} actor
 * @property {unknown} [device] Only compared, by the source that tells devices apart.
 * @property {string | null} [build] the build this connection is served, by default the hub's
 * @property {(msg: WireMessage) => void} [send] throws if the transport cannot accept the message
 * @property {(code: number, why: string) => void} [on_close] `why` is `''` when the close gives no reason.
 * @property {() => Promise<void>} [drained] resolves once the transport has room: awaited between a stream's parts
 * @property {() => number} [buffered] the bytes the transport holds unsent, which `max_buffered` bounds
 * @property {HubSource | null} [reader] a source whose own reads the connection carries
 */

const utf8 = new TextEncoder();
/** @type {WireMessage} */
const OFFLINE = { type: 'offline' };
// UTF-8 notice plus the WebSocket framing for a short server text message.
const OFFLINE_BYTES = utf8.encode(JSON.stringify(OFFLINE)).length + 2;

// `msg` as the wire carries it (JSON), detached from the caller's objects; throws for one it cannot.
const as_wire = (/** @type {WireMessage} */ msg) => /** @type {WireMessage} */ (JSON.parse(JSON.stringify(msg)));

// Whether `offset` is one an item of the stream starts or ends at: the only places a tab can hold.
/** @param {Stream} st @param {number} offset */
const stream_holds = (st, offset) => offset === st.at || st.items.some((x) => x.end === offset);

// One part of a stream from `from` (wire rule 20), always with one item when any is left.
/** @param {Stream} st @param {number} from @param {{part_bytes: number, part_items: number}} limits @returns {StreamPart} */
function stream_part(st, from, { part_bytes, part_items }) {
  let i = from === st.at ? 0 : st.items.findIndex((x) => x.end === from) + 1;
  /** @type {unknown[]} */
  const items = [];
  let bytes = 1; // the array's brackets, less the comma each item's size counts and the first has none of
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

// What `Connection.held` has of a doc sent without its data: a version of no source, equal to none.
/** @type {OwnerVersion} */
const NO_DATA = Object.freeze({ owner: '', ver_base: '', ver_g: 0 });

// The record `Connection.held` keeps of a doc sent with its data.
const held_at = (/** @type {string} */ owner, /** @type {Version} */ { ver_base, ver_g }) => ({ owner, ver_base, ver_g });

const turn_key = (/** @type {string} */ order, /** @type {DocId} */ id) => `${order} ${id}`;

/** @param {OwnerVersion} v */
const version_key = (v) => JSON.stringify([v.owner, v.ver_base, v.ver_g]);

/** @returns {Walk} */
const new_walk = () => ({ groups: new Map(), seen: new Set(), waits: [], pushes: [], unread: [], continuations: new Set() });

/** @param {HubSource} source @param {TxChange[]} changes @param {Version} [version] @returns {TxMessage} */
const tx_of = (source, changes, { ver_base, ver_g } = source) => ({ type: 'tx', owner: source.owner, ver_base, ver_g, changes });

/** @typedef {{forced: {actor: Actor, jobs: RequestId[]}[]}} StopResult */
/**
 * @typedef {object} Walk One gathering's state.
 * @property {Map<HubSource, TxChange[]>} groups what to send, by owner
 * @property {Set<DocId>} seen
 * @property {Promise<unknown>[]} waits the answers sources in other processes owe for what is gathered
 * @property {import('./hub-common.mjs').PushBatch} pushes bounds new upstream requests from this walk
 * @property {[HubSource, TxChange][]} unread for `Hub.unread` to send: the `not_live` of docs a holder cannot read
 * @property {Set<DocId>} continuations whose next append has to wait for the socket
 */
/** @typedef {'sent' | 'released' | 'failed'} AppendOutcome */
/** @typedef {{stream: string, end: number, done: Promise<AppendOutcome>, resolve: (outcome: AppendOutcome) => void}} PendingAppend */
/** @typedef {{run: Promise<void>, commits: Map<string, PendingAppend>}} Parts */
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

// Each record ends at its own moment, which the concept states.
// @tt-about hub-connection
/** One tab's connection to a hub. Messages it sends land in `out`, or go to `send` when given. */
class Connection {
  /** @type {WireMessage[]} */ out = [];
  /** @type {WireMessage[]} noted as sent and not written yet, in order */ queued = [];
  /** @type {number} tells two connections of one actor apart in `Hub.demand` */ serial = 0;
  /** @type {boolean} */ closed = false;
  /** @type {boolean} told `offline`: it answers what is open, then closes */ offline = false;
  /** @type {HubSource | null} the source whose own reads it carries (source.md, A source that reads) */ reader = null;
  /** @type {boolean} a reader whose source said `offline`: it is sent its answers and nothing else */ quiet = false;
  /** @type {unknown} what the consumer's hub tells devices apart by (gad/hub-session.mjs) */ device = null;
  /** @type {Key | null} of its session doc, set by a source's `joined` */ session = null;
  /** @type {Key | null} of its tab doc, set with `session` */ tab = null;

  // What the tab asked for.
  /** @type {Set<DocId>} subscribed, pushed ones included */ subs = new Set();
  /** @type {Set<DocId>} `sub` sent, served or `not_found`, and no `unsub` or refusal since */ asked = new Set();
  /** @type {Set<DocId>} `unsub` sent and no `sub` since: never pushed */ released = new Set();
  /** @type {Set<DocId>} lists whose `sub` asked for no members */ without_members = new Set();
  /** @type {Map<DocId, View>} viewed without leaving */ viewing = new Map();

  // What it was sent.
  /** @type {Map<DocId, OwnerVersion>} the version last sent, or `NO_DATA`; kept after an `unsub` */ held = new Map();
  /** @type {Set<DocId>} told a `not_live` by `unread`, and sent no change with that field since */ marked = new Set();
  /** @type {Map<DocId, {stream: string, end: number}>} how far its stream was sent */ streams = new Map();
  /** @type {Map<DocId, Parts>} the transfer of the rest of its stream (wire rule 20) */ parts = new Map();
  /** @type {Promise<void>} the previous drain and send of one part on this connection */ part_turn = Promise.resolve();
  /** @type {Map<DocId, HubSource>} the source that still owes it a push */ missing_pushes = new Map();
  /** @type {Set<HubSource>} sources it was told the hub cannot reach (wire rule 21) */ told = new Set();

  // The requests being served.
  /** @type {Map<RequestId, ReturnType<typeof setInterval>>} unanswered → what says `working` (wire rule 18) */ working = new Map();
  /** @type {Map<RequestId, DocId>} the doc of each `sub` in `working` */ open_subs = new Map();
  /** @type {Map<RequestId, Version>} of a `sub` in `open_subs`: the last `tx` since with its doc whole */ sent_whole = new Map();
  /** @type {Map<DocId, object>} the load for a standing request, while a `denied` still ends that one */ standing_loads = new Map();
  /** @type {Map<string, Promise<unknown>>} `turn_key` → the last message of it still being served */ turns = new Map();
  /** @type {RequestId[]} the ids still open when it closed */ abandoned = [];

  // For tests.
  /** @type {('drop' | 'duplicate' | 'reorder')[]} */ faults = [];
  /** @type {WireMessage[]} the txs held back by reorder faults */ later = [];

  // What a tab's connection is owed. `ReaderConnection` answers each of these for a source's own reads.

  /** Whether it is a tab's: told `offline`, and by `stop()` drained. */
  get is_tab() { return true; }

  /** Whether it is sent what the docs it subscribes name: members and pushed referents. */
  get follows_names() { return true; }

  /** Whether `source`'s own reads are what it carries. @param {HubSource | undefined} source */
  own(source) { return false; }

  /** Whether it may be sent a doc its source holds as `d`. @param {DocRecord | undefined} d */
  serves(d) { return true; }

  /** Whether it may send a message of the type the hub takes by `rule`. @param {Takes | undefined} rule */
  may_send(rule) { return true; }

  /**
   * Whether the tentative doc `r` is reserved for it.
   * @param {Reservation | undefined} r
   * @returns {r is Reservation & {client: Connection}} the intersection keeps `r` possibly reserved when false
   */
  reserved_for(r) { return r?.client === this; }

  /** @param {{ver_base: string, build: string}} hub */
  welcome({ ver_base, build }) {
    this.deliver({ type: 'welcome', ver_base, build, actor: this.actor,
      ...(this.session == null ? {} : { session: this.session, tab: this.tab }) });
  }

  /** Tells it, once, that the hub cannot reach a source it is about to hear of. @param {HubSource} source */
  tell_upstream(source) {
    if (!source.unreachable || this.told.has(source)) return;
    this.told.add(source);
    this.deliver({ type: 'upstream', owner: source.owner, down: source.unreachable });
  }

  /** @param {Hub} hub @param {Actor} actor @param {Pick<ConnectOptions, 'send' | 'on_close' | 'drained' | 'buffered'>} io */
  constructor(hub, actor, { send, on_close, drained, buffered }) {
    this.hub = hub;
    this.actor = actor;
    this.send_fn = send;
    this.on_close = on_close;
    this.drained_fn = drained;
    this.buffered_fn = buffered;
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
    if (this.closed) return;
    this.queued.push(as_wire(msg));
    if (this.hub.holding) this.hub.unwritten.add(this); else this.write_queued();
  }

  /** Writes what is queued. A write can bring on a further send here, which goes out behind what was queued before it. */
  write_queued() {
    while (this.queued.length && !this.closed) {
      this.send_wire(this.queued.shift());
      this.check_buffered();
    }
  }

  /** Hands a JSON-detached message to the transport. @param {WireMessage} wire */
  send_wire(wire) {
    if (this.send_fn) this.send_fn(wire); else this.out.push(wire);
  }

  /** Also called by the WebSocket bridge after its ping and pong writes. */
  check_buffered() {
    // A tab that reads slower than its docs change is closed at the bound and resumes by version,
    // so no connection holds more unsent than the bound and the message that passed it.
    if (!this.closed && this.buffered_fn?.() > this.hub.max_buffered) this.hub.close(this, { code: 1013, why: 'slow reader' });
  }
}

/** The connection that carries a source's own reads (source.md, A source that reads). */
class ReaderConnection extends Connection {
  /** @param {Hub} hub @param {Actor} actor @param {ConstructorParameters<typeof Connection>[2]} io @param {HubSource} reader */
  constructor(hub, actor, io, reader) {
    super(hub, actor, io);
    this.reader = reader;
  }

  get is_tab() { return false; }
  get follows_names() { return false; } // source rule 23
  /** @param {HubSource | undefined} source */
  own(source) { return source === this.reader; } // source rule 22
  /** @param {DocRecord | undefined} d */
  serves(d) { return !d?.stream; } // source.md, *Left out*
  /** @param {Takes | undefined} rule */
  may_send(rule) { return rule?.read === true; }
  /** @param {Reservation | undefined} r @returns {r is Reservation & {client: Connection}} */
  reserved_for(r) { return false; }
  welcome() {}
  tell_upstream() {}
}

/** The hub over its sources. */
export class Hub {
  /** @type {HubSource[]} */ sources = [];
  /** @type {Set<Connection>} */ conns = new Set();
  /** @type {Set<Connection>} closed, their views still counted until `#left` */ leaving = new Set();
  /** @type {number} the last id of a request to a source: one count for the hub process (source rule 13) */ ids = 0;
  /** @type {number} the last `serial` given to a connection */ connected = 0;
  /** @type {[Connection, WireMessage, boolean][]} received and not started, each with whether it came after `offline` */ queue = [];
  /** @type {number} the requests being served that take time: actions, and subs their source loads */ work = 0;
  /** @type {Promise<void> | null} while `work` is not 0: settles when the hub is idle again */ running = null;
  /** @type {((value?: void) => void) | null} resolves `running` */ idle = null;
  /** @type {boolean} */ pumping = false;
  /** @type {boolean} while `relay` sends a tx to its connections */ relaying = false;
  /** @type {number} the `hold_writes` under way: what is sent meanwhile is queued on its connection */ holding = 0;
  /** @type {Set<Connection>} those with messages queued by `hold_writes` */ unwritten = new Set();
  /** @type {ReturnType<typeof setTimeout> | null} */ timer = null;
  /**
   * @type {{promise: Promise<StopResult>, resolve: (value: StopResult) => void,
   *   forced: StopResult['forced'], at: number, timer?: ReturnType<typeof setTimeout>} | null} once `stop()` ran
   */
  stopped = null;
  ledger = new FluxLedger({
    send_flux: (source, kind, key, connections) => this.#send_flux(source, kind, key, connections),
    leave_later: (conn, fluxed) => this.#leave_later(conn, fluxed),
  });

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
    flux: {
      order: 'flux', refusal: 'result',
      invalid: (msg) => (typeof msg.field !== 'string' ? 'flux needs a field' : null),
      serve: (hub, conn, msg) => hub.#flux(conn, msg, msg.value),
    },
    unflux: {
      order: 'flux', refusal: 'result',
      invalid: (msg) => (typeof msg.field !== 'string' ? 'unflux needs a field' : null),
      serve: (hub, conn, msg) => hub.#flux(conn, msg, undefined),
    },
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
    for (const s of sources) this.add(s);
  }

  /** Whether `stop()` has run. */
  get stopping() { return this.stopped !== null; }

  /**
   * Attaches a source, also after the hub was made: one that registers while the hub runs. What the
   * connections already want of it is pushed, or asked of it, now (wire rules 6 and 8). Throws when a doc it or a
   * source here reserved as tentative is held or reserved in the other: a tentative doc is in no source's `docs`.
   * @param {HubSource} source
   * @returns {HubSource}
   */
  add(source) {
    // First, since each can refuse: a refused source is then registered on neither side.
    const added = !this.sources.includes(source);
    if (added) for (const s of this.sources) refuse_reserved(s, source);
    source.attach?.(this);
    if (added) this.sources.push(source);
    source.hubs.add(this);
    if (added) this.#serve_standing(source);
    return source;
  }

  // Serves the docs wanted before their source was added: those a tab asked for itself, and those a doc its
  // connection subscribes names. A doc whose `sub` is still loading is not in `asked`: `#load` looks its
  // source up again when that load ends.
  /** @param {HubSource} source */
  #serve_standing(source) {
    this.#follow_views(source, source.docs.values());
    // The first load starts now, each later one when the one before it has ended.
    /** @type {Promise<void> | null} */
    let loads = null;
    for (const conn of [...this.conns]) {
      if (conn.closed || conn.quiet) continue;
      /** @type {DocId[]} */
      const ids = [];
      for (const id of new Set([...conn.asked, ...(conn.follows_names ? this.#named(conn).keys() : [])])) {
        if (this.#source_of(...split(id)) !== source) continue;
        // A source in another process is asked through `want`, by `#gather`.
        if (source.load && !source.want && conn.asked.has(id) && !conn.subs.has(id)) {
          const load = () => this.#load_standing(conn, source, id);
          loads = (loads ? loads.then(load) : load()).catch((e) => console.error('gad hub:', e));
          this.#track(loads);
        } else ids.push(id);
      }
      this.#push_standing(conn, ids);
    }
  }

  // Loads a doc for a request that was answered `not_found` before its source was added, then pushes
  // it. `denied` ends the request (wire rule 8), unless a `sub` of the doc is open as the load
  // starts or arrives during it: that one's own answer decides. The request stands after any other failure.
  /** @param {Connection} conn @param {HubSource} source @param {DocId} id */
  async #load_standing(conn, source, id) {
    const [kind, key] = split(id);
    const moved = () => this.#source_of(kind, key) !== source;
    const load = {};
    // While it waited its turn the request may have ended, been served, or passed to another source.
    if (conn.closed || conn.quiet || !conn.asked.has(id) || conn.subs.has(id) || moved()) return;
    if (![...conn.open_subs.values()].includes(id)) conn.standing_loads.set(id, load);
    try {
      await source.load({ kind, key, actor: conn.actor, version: null, client: conn });
      // The tab may have sent `unsub` meanwhile.
      if (!moved() && !conn.quiet && conn.asked.has(id)) this.#push_standing(conn, [id]);
    } catch (e) {
      const refused = logged_error_of(e, 'load', kind, key).class;
      if (refused !== 'denied' || moved() || conn.standing_loads.get(id) !== load) return;
      this.#end_refused(conn, id);
    }
  }

  // Pushes the docs of `ids` the connection neither subscribes nor released, with what they name.
  // No request waits for them, so nothing waits for the answers a source still owes. `from` is as `#gather` takes it.
  /** @param {Connection} conn @param {DocId[]} ids @param {HubSource} [from] */
  #push_standing(conn, ids, from) {
    const walk = new_walk();
    for (const id of ids) this.#gather_pushed(conn, id, walk, from);
    this.#send_groups(conn, walk.groups);
  }

  /**
   * Says whether the hub can reach `source`'s owner (wire rule 21): `down` is `{why}`, or null once it can
   * again and holds every doc current. A tab that subscribes a doc of the owner is told now, and any other
   * before it is sent something of the owner's (`Connection.tell_upstream`).
   * @param {HubSource} source
   * @param {{why: string} | null} down
   */
  reach(source, down) {
    source.unreachable = down ?? null;
    // Every tab is noted and its notice queued before any is written: a write can change the reachability again.
    this.hold_writes(() => {
      for (const conn of this.#tabs()) {
        if (conn.closed) continue;
        if (down) {
          if ([...conn.subs].some((id) => source.docs.has(id))) conn.tell_upstream(source);
        } else if (conn.told.delete(source)) conn.deliver({ type: 'upstream', owner: source.owner, down: null });
      }
    });
  }

  /**
   * Passes on that a source in another process cannot read a doc: `not_live` alone, at the version the
   * connection holds, so it takes nothing else of the doc and keeps that version (wire rules 2 and 5).
   * A connection sent nothing of the doc is told nothing, nor is one whose data came from another source that
   * still holds it. The `tx` names the owner the held version is of, or `source` when no source has it now.
   * @param {HubSource} source
   * @param {TxChange} ch with its `not_live` set
   * @param {Connection} conn
   */
  unread(source, { kind, key, not_live }, conn) {
    const id = id_of(kind, key);
    const at = conn.held.get(id);
    if (!at || !conn.subs.has(id) || conn.closed || conn.quiet || conn.own(source)) return;
    const from = at.ver_base === source.ver_base ? source : this.#sent_by_other(source, at);
    if (conn.own(from)) return;
    const theirs = from === source ? undefined : from?.docs.get(id);
    if (theirs && !unreadable(theirs)) return;
    const ver_g = from ? at.ver_g : source.docs.get(id)?.ver_g ?? source.sendable_version()?.ver_g;
    if (ver_g === undefined) return;
    conn.tell_upstream(source);
    if (from) conn.tell_upstream(from); // the tx names it, and `reach` told nothing if it no longer held the doc
    const version = from ? at : { ver_base: source.ver_base, ver_g };
    conn.deliver(tx_of(from ?? source, [{ kind, key, not_live }], version));
    conn.marked.add(id);
  }

  // The source other than `source` whose present run a version is of.
  /** @param {HubSource} source @param {Version} version @returns {HubSource | undefined} */
  #sent_by_other(source, version) { return this.sources.find((s) => s !== source && s.ver_base === version.ver_base); }

  /** The id of the next request this hub sends one of its sources (source rule 13). */
  next_id() { return ++this.ids; }

  /**
   * Who accounts for a doc now, one fresh object per open connection that does, oldest first. It only reads.
   * - `reader`: the `owner` of the source whose own reads the connection carries, else `null`.
   * - `request`: `'pending'` while a `sub` is unanswered, `'standing'` while the tab's own request holds, else
   *   `null`: `subscribed` with no request is a push, or a doc whose later `sub` was refused.
   * - `push_pending`: its source has yet to send it.
   * - `upstream`: a source counts the connection among the doc's readers.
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
   * Opens a connection; its first message is `welcome`. A `reader`'s is answered as a tab's is, but is sent no
   * `welcome` or `offline`, nothing of that source's own docs (source rule 22) and nothing a doc names (rule 23), and
   * once `quiet` its answers alone (rule 26).
   * @param {ConnectOptions} options
   * @returns {Connection}
   */
  connect({ actor, device = null, build = null, send, on_close, drained, buffered, reader = null }) {
    if (this.stopping && !reader) throw new Error('the hub is stopping');
    const io = { send, on_close, drained, buffered };
    const conn = reader ? new ReaderConnection(this, actor, io, reader) : new Connection(this, actor, io);
    conn.device = device;
    conn.serial = ++this.connected;
    this.conns.add(conn);
    try {
      // Before the welcome: the connection has no sub yet, so what a source commits here is not sent on it.
      for (const s of this.sources) s.joined?.(conn);
      conn.welcome({ ver_base: this.ver_base, build: build ?? this.build });
    } catch (e) {
      // The caller still owns the transport when connecting throws.
      conn.on_close = undefined;
      try { this.close(conn); }
      catch (cleanup_error) { console.error('gad hub: connection cleanup failed:', cleanup_error); }
      throw e;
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
    if (!conn.may_send(takes)) return this.close(conn, { code: 1008, why: `a source sends no ${msg.type}` });
    if (!takes) return this.close(conn, { code: 1008, why: `the hub receives no ${msg.type}` });
    const late = conn.offline;
    if (takes.refusal) {
      if (conn.working.has(msg.id)) return this.close(conn, { code: 1008, why: `id ${msg.id} is already open` });
      // Before the ack: a close that sending it brings on ends this job's timer with the others.
      this.#working(conn, msg.id);
      try {
        if (!late || msg.type === 'method') takes.received?.(conn, msg);
      } catch (e) {
        this.#write_failed(conn, e);
      }
      if (conn.closed) return;
    }
    this.queue.push([conn, msg, late]);
    if (this.auto && !this.timer) this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 0);
  }

  /** @param {Connection} conn @param {unknown} error */
  #write_failed(conn, error) {
    console.error('gad hub:', error);
    try { this.close(conn, { code: 1011, why: 'write failed' }); }
    catch (e) { console.error('gad hub:', e); } // a failing close hook must not interrupt other tabs
  }

  // Wire rule 18: says `working` every `working_ms` until the answer or the close. A quiet reader is sent none
  // (source rule 26).
  /** @param {Connection} conn @param {RequestId} id */
  #working(conn, id) {
    const timer = setInterval(() => {
      if (conn.quiet) return;
      try { conn.deliver({ type: 'working', id }); }
      catch (e) { this.#write_failed(conn, e); }
    }, this.working_ms);
    timer.unref?.();
    conn.working.set(id, timer);
  }

  /** @param {Connection} conn @param {RequestId} id */
  #worked(conn, id) {
    clearInterval(conn.working.get(id));
    conn.working.delete(id);
  }

  /** Starts everything received and resolves once the hub is idle: nothing queued and nothing being served. */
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

  // Serves one message now, or behind the earlier one of its order class and doc on its connection (wire rule 17).
  /** @param {Connection} conn @param {WireMessage} msg @param {boolean} late */
  #start(conn, msg, late) {
    const takes = Hub.#TAKES.get(msg.type);
    let key;
    try { key = takes.order && turn_key(takes.order, id_of(msg.kind, msg.key)); }
    catch (e) {
      // The request may already have a job even if its doc cannot be used to order it.
      if (takes.refusal) this.#refuse(conn, msg, logged_error_of(e, msg.type, msg.kind, msg.key, msg.id));
      else console.error('gad hub:', e);
      return;
    }
    const before = key && conn.turns.get(key);
    const served = before ? before.then(() => this.#serve(conn, msg, late)) : this.#serve(conn, msg, late);
    if (!(served instanceof Promise)) return;
    // Sending a refusal can throw: caught here, so the turn and the work still end.
    const run = served.catch((e) => console.error('gad hub:', e));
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
    run.then(() => { this.work--; this.#pump(); }).catch((e) => console.error('gad hub:', e));
  }

  // One message, answered once whatever happens: a request after `offline` is refused unrun (wire
  // rule 13), and one that fails unexpectedly is answered `internal`. Returns a promise only when
  // the request takes time; it rejects only if sending the refusal throws.
  /** @param {Connection} conn @param {WireMessage} msg @param {boolean} late @returns {Promise<void> | undefined} */
  #serve(conn, msg, late) {
    if (conn.closed) return undefined;
    const takes = Hub.#TAKES.get(msg.type);
    const list = takes.without_members?.(msg) ? id_of(msg.kind, msg.key) : null;
    const new_mode = list !== null && !conn.without_members.has(list);
    const failed = (/** @type {unknown} */ e) => {
      // A sub its source answers `not_found` stands, and its setting with it (wire rules 6 and 8).
      const error = error_of(e);
      const stands = error.class === 'not_found' && conn.asked.has(list);
      if (new_mode && !stands) {
        conn.without_members.delete(list);
        // A list still subscribed pushes its members again. `relay` left out those it came to name meanwhile.
        const source = conn.subs.has(list) && conn.follows_names ? this.#source_at(msg.kind, msg.key, msg.version) : undefined;
        const d = source?.docs.get(list);
        if (d) this.#push_standing(conn, [...this.#members(d)], source);
      }
      // A failed presence message has nothing to answer.
      if (msg.id !== undefined && conn.working.has(msg.id)) {
        if (error.class === 'internal') console.error('gad hub:', e, msg.type, msg.kind, msg.key, msg.id);
        this.#refuse(conn, msg, error);
      }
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
   * Says `offline` on every connection and closes each once its jobs are answered, or at `timeout` ms. Resolves,
   * once no connection is left, to the ids each connection the deadline closed still had open, which the tabs send
   * again (wire rule 14). A later call gives the same promise, and its `timeout` counts if it ends sooner.
   * @param {{timeout?: number, at?: number}} [options] `at` lets the bridge pass its absolute inner deadline.
   * @returns {Promise<StopResult>}
   */
  stop({ timeout, at = timeout === undefined ? undefined : Date.now() + timeout } = {}) {
    const first = !this.stopped;
    this.stopped ??= { ...Promise.withResolvers(), forced: [], at: Infinity };
    this.#deadline(at);
    if (first) {
      for (const c of this.#tabs()) this.#stop_notice(c);
      this.#drain();
    }
    this.#settled();
    return this.stopped.promise;
  }

  /**
   * Moves one tab to a new connection while the hub runs on, as when its actor is to be named again: says
   * `offline` on this one, answers every request already received, then closes it 1001 (wire rule 13). There is
   * no deadline: `close` ends a connection that must go now. Does nothing on a reader's.
   * @param {Connection} conn
   */
  offline(conn) {
    if (conn.closed || conn.offline || !conn.is_tab || this.stopping) return;
    this.#say_offline(conn);
    this.#drain();
  }

  /** @param {Connection} conn */
  #say_offline(conn) {
    if (conn.offline) return;
    conn.offline = true; // before the send: what it brings on is already late
    try { conn.deliver(OFFLINE); }
    catch (e) { this.#write_failed(conn, e); }
  }

  // Keep the stop notice from making an otherwise healthy connection a slow reader while jobs remain.
  /** @param {Connection} conn */
  #stop_notice(conn) {
    if (conn.closed || conn.offline) return;
    const buffered = conn.buffered_fn?.();
    if (conn.jobs.size && buffered > this.max_buffered - OFFLINE_BYTES) {
      this.#wait_stop_notice(conn, buffered).catch((e) => this.#write_failed(conn, e));
      return;
    }
    this.#say_offline(conn);
  }

  /** @param {Connection} conn @param {number} buffered */
  async #wait_stop_notice(conn, buffered) {
    try {
      const drained = buffered > 0 ? conn.drained_fn?.() : undefined;
      await (drained ?? new Promise((resolve) => setTimeout(resolve, 10).unref?.()));
    } catch (error) {
      if (!conn.closed) {
        console.error('gad hub:', error);
        conn.check_buffered();
      }
      // A failed wait alone gives no reason to abandon the jobs before the stop deadline.
      return;
    }
    this.#stop_notice(conn);
    this.#drain();
  }

  // Closes what is still open at `at`, unless an earlier call's deadline comes first.
  /** @param {number} [at] */
  #deadline(at) {
    if (at === undefined || !this.#tabs().length) return;
    if (at >= this.stopped.at) return;
    clearTimeout(this.stopped.timer);
    this.stopped.at = at;
    const t = setTimeout(() => {
      for (const c of this.#tabs()) {
        this.stopped.forced.push({ actor: c.actor, jobs: [...c.jobs] });
        this.close(c, { code: 1001, why: 'stop deadline' });
      }
    }, Math.max(0, at - Date.now()));
    t.unref?.();
    this.stopped.timer = t;
  }

  // The connections of tabs. A reader's lives and ends with its source's connection (gad/hub-source.mjs).
  #tabs() { return [...this.conns].filter((c) => c.is_tab); }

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
    const fluxed = this.ledger.fields_of(conn);
    if (conn.viewing.size) this.leaving.add(conn);
    if (conn.viewing.size || fluxed.length) this.#leave_later(conn, fluxed);
    // Its tentative docs end with it, before anything `on_close` brings on.
    for (const s of this.sources) s.end_reservations?.(conn);
    // A release can commit. When a send of `relay` brought this close on, it waits until every connection has the
    // tx being relayed, which a tab sent the newer one first would drop (wire rule 2).
    const release = () => { for (const s of this.sources) s.release(conn); };
    if (this.relaying) queueMicrotask(release); else release();
    this.conns.delete(conn);
    try { conn.on_close?.(how.code ?? (this.stopping || conn.offline ? 1001 : 1000), how.why ?? ''); }
    finally { this.#settled(); }
  }

  // Has `#left` run for a closed connection one delay from now.
  /** @param {Connection} conn @param {string[]} fluxed as `#left` takes them */
  #leave_later(conn, fluxed) { setTimeout(() => this.#left(conn, fluxed), this.leaving_ms).unref?.(); }

  // A transport's close may have no hub pass after it. Commit the end of presence and edits here.
  /** @param {Connection} conn @param {string[]} fluxed keys of fields, as `FluxLedger.fields_of` gives them */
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
    this.leaving.delete(conn);
    for (const f of fluxed) {
      if (!this.ledger.has_edit(f, conn)) continue;
      const [id, field] = flux_key_parts(f);
      const [kind, key] = split(id);
      const source = this.ledger.source_of_key(f);
      const log_failure = (/** @type {unknown} */ error) => console.error('gad hub: could not take back flux:', error, kind, key, field);
      try { this.ledger.edit(source, conn, kind, key, { field, value: undefined })?.catch(log_failure); }
      catch (error) { log_failure(error); continue; }
      sources.add(source);
    }
    for (const s of sources) s.commit_pending();
  }

  /** Detaches from the sources, as a hub process that ends. */
  detach() { for (const s of this.sources) s.hubs.delete(this); }

  #drain() {
    for (const c of this.conns) {
      if (c.jobs.size || this.queue.some(([q]) => q === c)) continue;
      if (this.stopping && c.is_tab && !c.offline) this.#stop_notice(c);
      if (c.offline) this.close(c);
    }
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

  // The source of a request that names a version: the one whose run that version is of, while it holds the
  // doc, so an action and a resume go where the tab's data came from (wire rules 7 and 11).
  /** @param {Kind} kind @param {Key} key @param {Version | null | undefined} version @returns {HubSource | undefined} */
  #source_at(kind, key, version) {
    const id = id_of(kind, key);
    return this.sources.find((s) => s.ver_base === version?.ver_base && s.docs.has(id)) ?? this.#source_of(kind, key);
  }

  // The source whose run the doc was last sent to the connection from, while it holds it.
  /** @param {Connection} conn @param {DocId} id @returns {HubSource | undefined} */
  #source_sent(conn, id) {
    const h = conn.held.get(id);
    return this.sources.find((s) => s.owner === h?.owner && s.ver_base === h.ver_base && s.docs.has(id));
  }

  // The source whose copy of the doc a connection's flux marks: the one it was sent. A reconnecting tab sends its
  // flux before its `sub` (wire rule 22), so that one goes where its closed connection left the mark.
  /** @param {Connection} conn @param {Kind} kind @param {Key} key @param {{field: Field, value: unknown}} mark */
  #marked_source(conn, kind, key, mark) {
    const id = id_of(kind, key);
    return this.#source_sent(conn, id)
      ?? this.sources.find((s) => s.docs.has(id) && this.ledger.resends(s, conn, id, mark))
      ?? this.#source_of(kind, key);
  }

  // A source other than `source` that holds the doc.
  /** @param {HubSource} source @param {DocId} id @returns {HubSource | undefined} */
  #holder_beside(source, id) { return this.sources.find((s) => s !== source && s.docs.has(id)); }

  // Whether another source holds a doc `source` removed and may serve it to this connection: a
  // reading source is served neither its own docs nor a doc with a stream.
  /** @param {Connection} conn @param {HubSource} source @param {DocId} id */
  #stays(conn, source, id) {
    const holder = this.#holder_beside(source, id);
    return !!holder && !conn.own(holder) && conn.serves(holder.docs.get(id));
  }

  // Sends a doc another source removed as its holder has it, unless the connection was sent that already: a
  // version of the holder's in `held` says so. Of one the holder cannot read, its `not_live` goes into
  // `walk.unread`, for `unread` to send. A holder whose data may be old is asked, and the connection is looked at
  // again once it answers. Either way the holder counts the connection.
  /** @param {Connection} conn @param {DocId} id @param {Walk} walk */
  #gather_holder(conn, id, walk) {
    const [kind, key] = split(id);
    const holder = this.#source_of(kind, key);
    const d = holder.docs.get(id);
    const at = conn.held.get(id);
    const asked = conn.closed ? undefined : holder.want?.(kind, key, conn); // a closed one would never be released
    if (holder.stale?.(id)) {
      asked?.then(() => {
        if (conn.closed || conn.quiet || !conn.subs.has(id)) return;
        const again = new_walk();
        this.#gather_holder(conn, id, again);
        // The holder's own answer has told the connection when that one cannot read the doc.
        for (const [s, c] of again.unread) if (s !== holder) this.unread(s, c, conn);
        this.#send_groups(conn, again.groups);
      }, () => {}) // refused: a later answer that confirms the doc sends it
        .catch((e) => console.error('gad hub:', e)); // the send itself can throw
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

  // Source rule 22: a source's `sub` or `method` of a doc it serves itself is `denied`.
  /** @param {Connection} conn @param {HubSource | undefined} source @returns {WireError | null} */
  #own(conn, source) {
    return conn.own(source) ? { class: 'denied', why: 'a source reads only docs of other owners' } : null;
  }

  // The one answer to a job: a second is a hub bug and throws. An answer JSON cannot write throws with the job
  // still open, so `#serve` answers it `internal`. A transport write failure closes with the id open.
  /** @param {Connection} conn @param {WireMessage} msg the answer */
  #answer(conn, msg) {
    if (conn.closed) return;
    if (!conn.working.has(msg.id)) throw new Error(`id ${msg.id} answered twice or never asked`);
    const wire = as_wire(msg);
    try {
      conn.write_queued(); // what was sent before the answer goes out before it
      if (conn.closed) return;
      conn.send_wire(wire);
    } catch (e) { this.#write_failed(conn, e); return; }
    // A synchronous transport can close from inside its send callback. A returned write still counts.
    if (conn.closed) {
      const abandoned = conn.abandoned.indexOf(msg.id);
      if (abandoned >= 0) conn.abandoned.splice(abandoned, 1);
      return;
    }
    conn.open_subs.delete(msg.id);
    conn.sent_whole.delete(msg.id);
    this.#worked(conn, msg.id);
    conn.check_buffered();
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
      // A closed connection's views count until `#left`, so they move too.
      for (const conn of [...this.conns, ...this.leaving]) {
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

  /** @param {Connection} conn @param {WireMessage} msg a `sub` @param {boolean} downgrade @returns {Promise<void> | void} */
  #load(conn, msg, downgrade) {
    const { kind, key } = msg;
    const id = id_of(kind, key);
    const source = this.#source_at(kind, key, msg.version);
    const own = this.#own(conn, source);
    if (own) return this.#refuse(conn, msg, own);
    // `client` lets a source in another process count this connection among the doc's readers.
    let loading;
    try {
      loading = source?.load?.({ kind, key, actor: conn.actor, version: msg.version ?? null, client: conn });
    } catch (e) { loading = Promise.reject(e); } // a load that throws refuses as one that rejects does
    if (typeof loading?.then !== 'function') return this.#sub(conn, msg, downgrade);
    // Nothing is subscribed while it loads; `#serve` has already noted its `push_members: false`. Another source,
    // as one added meanwhile, can serve the doc by the time the load ends, and is then asked.
    const moved = () => this.#source_at(kind, key, msg.version) !== source;
    return Promise.resolve(loading).then(
      () => { if (!conn.closed) return moved() ? this.#load(conn, msg, downgrade) : this.#sub(conn, msg, downgrade); },
      (e) => {
        // A refusal by a source that no longer serves the doc does not answer the tab. It ends the read there.
        if (!conn.closed && moved()) {
          if (logged_error_of(e, 'load', kind, key).class !== 'not_found' && !conn.subs.has(id) && conn.missing_pushes.get(id) !== source) source.unwant?.(kind, key, conn);
          return this.#load(conn, msg, downgrade);
        }
        // After `not_found` the request stands until its `unsub`. `#sub` answers for a doc made since the load
        // read, which `relay` did not send here, for a resume, with `gone` (wire rule 7), and for the connection a
        // tentative doc is reserved for.
        if (e?.class === 'not_found' && !conn.closed) {
          const reserved = conn.reserved_for(source.reserved.get(id));
          if (source.docs.has(id) || msg.version || reserved) return this.#sub(conn, msg, downgrade);
          conn.released.delete(id);
          conn.asked.add(id);
          if (msg.push_members !== false) conn.without_members.delete(id); // as `#sub` upgrades
        } else this.#end_refused(conn, id);
        throw e;
      },
    );
  }

  // Ends a refused request (wire rule 8). A connection that does not subscribe the doc then no longer reads it,
  // except at a source that still owes it the push of a doc it subscribes names.
  /** @param {Connection} conn @param {DocId} id */
  #end_refused(conn, id) {
    conn.asked.delete(id);
    if (conn.subs.has(id)) return;
    conn.without_members.delete(id);
    const owing = this.#called_for(conn).has(id) ? conn.missing_pushes.get(id) : undefined;
    if (owing === undefined) conn.missing_pushes.delete(id);
    this.#unwant(conn, id, owing);
  }

  // Ends a connection's read of a doc at every source but `except`: the one that counts it need not be the one
  // `#source_of` names now.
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
    const edited = this.ledger.edited_source(conn, id_of(kind, key), msg.field);
    const source = value === undefined && edited ? edited : this.#marked_source(conn, kind, key, { field: msg.field, value });
    const answer = (/** @type {WireError | undefined} */ error = undefined) => this.#answer(conn, { type: 'result', id: msg.id, ...(error ? { error } : {}) });
    const failed = (/** @type {unknown} */ e) => answer(logged_error_of(e, msg.type, kind, key, msg.id));
    if (!source) return answer({ class: 'not_found', why: `no ${kind} ${key}` });
    const failed_to_move = (/** @type {unknown} */ e) => console.error('gad hub: could not take back flux:', e, kind, key, msg.field);
    try {
      // The connection was sent another copy since it made its edit: that one's mark ends first.
      if (edited && edited !== source) {
        this.ledger.edit(edited, conn, kind, key, { field: msg.field, value: undefined })?.catch(failed_to_move);
        edited.commit_pending();
      }
      const sent = this.ledger.edit(source, conn, kind, key, { field: msg.field, value });
      if (sent) return sent.then(() => answer(), failed);
      return answer();
    } catch (e) { return failed(e); }
  }

  /** @param {Connection} conn @param {WireMessage} msg a `method` @returns {Promise<void> | void} */
  #method(conn, msg) {
    const { kind, key } = msg;
    const source = this.#source_at(kind, key, msg.version);
    const own = this.#own(conn, source);
    if (own) return this.#refuse(conn, msg, own);
    if (!source) return this.#refuse(conn, msg, { class: 'not_found', why: `no ${kind} ${key}` });
    // The owner commits, and `relay` sends the tx, before this answer (wire rule 10).
    // A stream the action appended to may still be going out in parts: the answer follows the last (rule 20).
    return source.run(msg.name, kind, key, msg.params, { actor: conn.actor, version: msg.version, req: msg.req, client: conn }).then(
      async ({ result, versions, tentative }) => {
        // A connection that closed while the action ran holds nothing: what the run reserved for it ends.
        if (conn.closed) return source.release(conn);
        // Before the answer that names them. A run answered from its `req` record names another connection's.
        for (const t of tentative ?? []) {
          const r = source.reserved.get(id_of(t.kind, t.key));
          if (r?.client === conn) this.tentative(source, r);
        }
        const parts = [];
        for (const version of versions) {
          const key = version_key(version);
          for (const { commits } of conn.parts.values()) {
            const part = commits.get(key);
            if (part) parts.push(part.done);
          }
        }
        if (parts.length && (await Promise.all(parts)).includes('failed') && !conn.closed) {
          throw new Error('stream transfer ended before the committed append was sent');
        }
        this.#answer(conn, { type: 'result', id: msg.id, ...(result === undefined ? {} : { result }), versions });
      },
      (e) => this.#refuse(conn, msg, logged_error_of(e, 'method', msg.name, kind, key, msg.id)),
    );
  }

  /** @param {Connection} conn @param {WireMessage} msg a `sub` @param {boolean} downgrade @returns {Promise<void> | void} */
  #sub(conn, msg, downgrade) {
    const { kind, key, version } = msg;
    const id = id_of(kind, key);
    const source = this.#source_at(kind, key, version);
    const own = this.#own(conn, source);
    if (own) {
      this.#unwant(conn, id);
      return this.#refuse(conn, msg, own);
    }
    const upgrade = msg.push_members !== false && conn.without_members.delete(id);
    conn.released.delete(id);
    conn.asked.add(id); // also when refused `not_found` below: the request stands until its `unsub`
    if (!source) return this.#refuse(conn, msg, { class: 'not_found', why: `no ${kind} ${key}` });
    const d = source.docs.get(id);
    // This can send a kept membership tx, which then answers this sub with its whole list (`pushed` below).
    if (downgrade && conn.missing_pushes.size) this.#drop_unneeded_pushes(conn);
    if (!d) {
      const r = source.reserved.get(id);
      // The connection a tentative doc is reserved for is answered with it again, a reading source excepted.
      if (conn.reserved_for(r)) {
        const owed = this.tentative(source, r, { pushed: false });
        // At the version it was sent at, as below: the send can bring on a commit of another doc.
        const ready = () => {
          conn.tell_upstream(source); // `reach` looks in `docs` alone
          this.#answer(conn, { type: 'ready', id: msg.id, version: conn.sent_whole.get(msg.id) });
        };
        return owed.length ? Promise.allSettled(owed).then(ready) : ready();
      }
      // A tentative doc lives on one connection: its actor's resume on another ends it, and is answered `gone`.
      if (r && version && r.actor === conn.actor) source.unreserve(kind, key);
      if (!version) return this.#refuse(conn, msg, { class: 'not_found', why: `no ${kind} ${key}` });
      // Use the previous owner's version if available, or that of the source that answered the
      // load. A remote owner's `welcome` supplies no `ver_g`.
      const previous = this.sources.find((s) => s.ver_base === version.ver_base && s.kinds.has(kind));
      const previous_own = this.#own(conn, previous);
      const previous_at = previous_own ? null : previous?.sendable_version();
      const was = previous_at ? previous : source;
      const at = previous_own ? null : previous_at ?? source.sendable_version();
      if (!at) {
        conn.asked.delete(id);
        this.#unwant(conn, id);
        return this.#refuse(conn, msg, previous_own ?? { class: 'transient', why: 'the source has no version for the removal yet' });
      }
      conn.tell_upstream(was);
      this.#send(conn, tx_of(was, [{ kind, key, gone: true }], at));
      return this.#answer(conn, { type: 'ready', id: msg.id });
    }
    // source.md, *Left out*: a doc with a stream is not served to a source that reads it.
    if (!conn.serves(d)) {
      conn.asked.delete(id);
      conn.subs.delete(id);
      conn.missing_pushes.delete(id);
      this.#unwant(conn, id);
      return this.#refuse(conn, msg, { class: 'denied', why: 'a doc with a stream is not served to a reading source' });
    }
    // Rule 19: the stream goes on from the offset the tab holds, when that is a place in it, else from its start.
    const offset = msg.offset;
    if (d.stream && offset && offset.stream === d.stream.id && stream_holds(d.stream, offset.end)) {
      conn.streams.set(id, { stream: offset.stream, end: offset.end });
    } else conn.streams.delete(id);
    const unchanged = version && this.#unchanged(conn, source, d, version);
    // A doc sent whole since the sub arrived, at the version its source holds now, is not sent again. Rule 5 takes
    // a `ready` only for a doc carried since the sub, so an earlier send does not count, nor what `held` says.
    const h = conn.sent_whole.get(msg.id);
    const pushed = conn.subs.has(id) && !d.stream && h && h.ver_base === source.ver_base && h.ver_g === d.ver_g;
    conn.subs.add(id);
    const walk = new_walk();
    walk.groups.set(source, []);
    let at;
    if (unchanged || pushed) {
      at = unchanged ? { ver_base: version.ver_base, ver_g: version.ver_g } : h;
      if (unchanged) {
        // Before any send, which can bring on a commit that moves it.
        conn.held.set(id, held_at(source.owner, at));
        conn.missing_pushes.delete(id);
        conn.tell_upstream(source);
      }
      // An upgrade asks for the members of an unchanged list too. A push that answered this sub with the list
      // can still be waiting for its named docs on another open sub.
      if ((upgrade || (pushed && !unchanged)) && conn.follows_names) {
        walk.seen.add(id);
        const names = pushed && !unchanged ? this.#names(conn, id, d) : this.#members(d);
        for (const named of names) this.#gather_pushed(conn, named, walk, source);
      }
    } else this.#gather(conn, id, 'sub', walk, source);
    this.#send_groups(conn, walk.groups);
    // Not the source's version now: a send above can bring on a commit that leaves this doc as it was.
    at ??= conn.sent_whole.get(msg.id) ?? { ver_base: source.ver_base, ver_g: source.ver_g };
    // The answer follows every member another process owes (rule 6) and the last part of the doc's stream (rule 20).
    const { waits } = walk;
    if (conn.parts.has(id)) waits.push(conn.parts.get(id).run);
    // It names the version the doc was sent whole at. A doc sent with no data names none: it confirms nothing.
    const ready = { type: 'ready', id: msg.id, ...(unreadable(d) ? {} : { version: at }), ...(unchanged ? { unchanged: true } : {}) };
    const finish = () => {
      // The source may have gone away while this waited, and `reach` told nothing if it no longer held the doc.
      conn.tell_upstream(source);
      this.#answer(conn, ready);
      // The tab takes `unchanged` to say the doc has no `not_live`, so one the doc stands with follows (rule 7).
      const not_live = unchanged && source.docs.get(id)?.fields.not_live;
      if (not_live) conn.deliver(tx_of(source, [{ kind, key, not_live }], at));
      // An edit may have ended while this tab was away with no new version. After `ready`, the tab can apply this.
      if (unchanged && conn.is_tab && source.docs.get(id)?.fields.flux) this.#send_flux(source, kind, key, [conn]);
    };
    const end = () => {
      if (conn.closed) return undefined;
      // A `tx` of the doc sent meanwhile, also one a send above brought on, ended the version `unchanged` confirms
      // (rule 7): the resume is served again. So did a change its source keeps from this connection for now (`defer`).
      const now = source.docs.get(id);
      const current = now && source.ver_base === at.ver_base && now.ver_g <= at.ver_g;
      if (unchanged && !(current && same(conn.held.get(id), held_at(source.owner, at)))) return this.#load(conn, msg, false);
      return finish();
    };
    if (!waits.length) return end();
    return (async () => {
      await Promise.allSettled(waits);
      while (conn.parts.has(id)) await conn.parts.get(id).run; // an append since the last part may have begun another
      await end();
    })();
  }

  /**
   * Sends a tentative doc to the connection it is reserved for, whole and marked `tentative`, and subscribes it.
   * The referents of its pushed relations go with it. Returns the answers sources in other processes owe for them.
   * It is `pushed`, unless the connection subscribes it already or it answers that connection's own `sub`. A
   * connection of another hub, a closed one, one that unsubscribed the doc and a reader's are sent nothing.
   * @param {HubSource} source
   * @param {Reservation} r
   * @param {{pushed?: boolean}} [options]
   * @returns {Promise<unknown>[]}
   */
  tentative(source, r, { pushed = true } = {}) {
    const conn = /** @type {Connection} */ (r.client);
    const id = id_of(r.kind, r.key);
    if (!this.conns.has(conn) || !conn.reserved_for(r) || conn.closed || (pushed && conn.released.has(id))) return [];
    source.sendable_version(); // the tx names the source's version, which is at least 1 from here
    const c = this.#with_fields(/** @type {TxChange} */ ({ kind: r.kind, key: r.key, data: r.data }), { fields: {}, members: null });
    c.tentative = true;
    // A doc the connection subscribes already is no push: a restarted owner sends it again as its own.
    if (pushed && !conn.subs.has(id)) c.pushed = true;
    conn.subs.add(id);
    const walk = new_walk();
    walk.groups.set(source, [c]);
    walk.seen.add(id);
    for (const named of this.#referents(r)) this.#gather_pushed(conn, named, walk, source);
    this.#send_groups(conn, walk.groups);
    return walk.waits;
  }

  // Unchanged only for a version of this run at or after the doc's last change (rule 7). It answers for the doc
  // alone, never for a member, and never for a doc this connection was sent at another version.
  /** @param {Connection} conn @param {HubSource} source @param {DocRecord} d @param {Version} version @returns {boolean} */
  #unchanged(conn, source, d, version) {
    if (version.ver_base !== source.ver_base || version.ver_g > source.ver_g || version.ver_g < d.ver_g) return false;
    // Nor for a doc its source is reading again, as the tab dropped `deriving` with its connection, or cannot read.
    if (d.deriving || unreadable(d)) return false;
    // Nor for a stream the tab holds less of than its source has (rule 19).
    if (d.stream && conn.streams.get(id_of(d.kind, d.key))?.end !== stream_end(d.stream)) return false;
    const h = conn.held.get(id_of(d.kind, d.key));
    return !h || (h.ver_base === version.ver_base && h.ver_g === version.ver_g);
  }

  // A doc sent whole carries all four fields, `null` for each one unset, and a list its members even when empty:
  // a tab keeps what no change carries. A field the change already carries stays.
  /** @param {TxChange} c @param {Pick<DocRecord, 'fields' | 'deriving' | 'members'>} d @returns {TxChange} */
  #with_fields(c, d) {
    if (d.members) c.members = d.members;
    for (const f of DOC_FIELDS) if (!(f in c)) c[f] = field_of(d, f);
    if (d.deriving) c.deriving = true;
    return c;
  }

  // A doc sent whole carries one part of its stream (rule 19): from where this connection was sent it, when that is
  // a place in it now, else from its start. On a continuation, an empty append keeps the held stream in a whole
  // doc update while `#send_groups` sends the remaining items through the drain turn.
  /** @param {Connection} conn @param {TxChange} c @param {DocRecord} d @returns {TxChange} */
  #with_stream(conn, c, d) {
    const id = id_of(d.kind, d.key);
    if (!d.stream) return c;
    const sent = conn.streams.get(id);
    const same_stream = sent?.stream === d.stream.id && stream_holds(d.stream, sent.end);
    const from = same_stream ? sent.end : d.stream.at;
    c.append = same_stream && from < stream_end(d.stream) && (conn.parts.has(id) || (conn.drained_fn && conn.buffered_fn))
      ? { stream: d.stream.id, at: from, end: from, items: [], more: true }
      : stream_part(d.stream, from, this);
    return c;
  }

  // Sends the rest of a doc's stream to this connection, one part a `tx` (rule 20), each after the transport has
  // room or, with none to ask, after a turn in which other messages go out. Each part reads the source anew, so
  // `relay` leaves an append to the transfer while its entry in `conn.parts` stands.
  /** @param {Connection} conn @param {DocId} id */
  #send_parts(conn, id) {
    if (conn.parts.has(id)) return;
    const [kind, key] = split(id);
    // What is left to send now, or null. The stream is the one of the source that last sent the doc here: another
    // that holds the doc too can come before it in `sources`.
    const left = () => {
      if (conn.closed || !conn.subs.has(id)) return null;
      const source = this.#source_sent(conn, id) ?? this.#source_of(kind, key);
      const d = source?.docs.get(id);
      const stream = d?.stream;
      const sent = conn.streams.get(id);
      return stream && conn.serves(d) && sent && sent.stream === stream.id && sent.end !== stream_end(stream) ? { source, d, stream, from: sent.end } : null;
    };
    const commits = /** @type {Parts['commits']} */ (new Map());
    const run = (async () => {
      try {
        // In a promise's turn, so the entry below is set before anything here can end it.
        await null;
        while (left()) {
          const before = conn.part_turn;
          const { promise, resolve } = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
          conn.part_turn = promise;
          try {
            await before;
            if (!left()) return;
            // A small write can refill the socket after the drain signal, before this turn resumes.
            do { await conn.drained_fn?.(); } while (left() && conn.drained_fn && conn.buffered_fn?.() > 0);
            const rest = left();
            if (!rest) return;
            const { source, d, stream, from } = rest;
            // The tab ends `deriving` on a newer version without the mark.
            const append = stream_part(stream, from, this);
            this.#send(conn, tx_of(source, [{ kind, key, append, ...(d.deriving ? { deriving: true } : {}) }]));
          } finally { resolve(); }
        }
      } catch (e) {
        // The sub's `ready` and an action's `result` follow the last part (rule 20), which this connection will not
        // get: it closes, before anything waiting on the transfer goes on, and the tab resumes from its offset.
        console.error('gad hub:', e);
        this.close(conn, { code: 1013, why: 'slow reader' });
      } finally {
        conn.parts.delete(id);
        // A live subscription still owes the offset. An unsubscribe ends the obligation.
        const outcome = !conn.closed && !conn.subs.has(id) ? 'released' : 'failed';
        for (const part of commits.values()) part.resolve(outcome);
      }
    })().catch((e) => console.error('gad hub:', e));
    conn.parts.set(id, { run, commits });
    this.#track(run);
  }

  // The changes that bring a doc to this connection, grouped by owner: the doc whole, then its members and the
  // referents of its pushed relations, each marked `pushed`. One no source has adds nothing, and `walk.waits`
  // collects the answers a source in another process owes. `walk.pushes` bounds new upstream requests,
  // while `want` records each reader and its owed answer immediately. Nothing is gathered for a closed
  // connection: `want` would count it among a doc's readers with nothing left to release it. `from` is the source
  // of the doc that names this one, which sends it when it holds it too.
  /** @param {Connection} conn @param {DocId} id @param {'sub' | 'pushed'} how @param {Walk} walk @param {HubSource} [from] */
  #gather(conn, id, how, walk, from) {
    const { groups, seen, waits } = walk;
    if (conn.closed || seen.has(id)) return;
    seen.add(id);
    const [kind, key] = split(id);
    const source = from?.docs.has(id) ? from : this.#source_of(kind, key);
    if (conn.own(source)) return;
    let d = source?.docs.get(id);
    // Source rule 7: a source in another process is told that this connection is owed the doc, held or not.
    if (how === 'pushed') {
      const asked = source?.want?.(kind, key, conn, walk.pushes);
      // A stale record is not held yet: it is pushed once its source has answered for it.
      if (source?.stale?.(id)) d = undefined;
      if (!d && source?.want) conn.missing_pushes.set(id, source);
      if (!d && typeof asked?.then === 'function') waits.push(asked);
    }
    // A reading source is sent no doc with a stream (source.md, *Left out*).
    if (!d || !conn.serves(d)) return;
    // The tab may have dropped the data it was sent before, so the doc goes whole once it is confirmed.
    if (unreadable(d)) conn.held.set(id, NO_DATA);
    /** @type {TxChange} */
    const c = { kind, key, ...(unreadable(d) ? {} : { data: d.data }) };
    this.#with_fields(c, d);
    if (!unreadable(d)) this.#with_stream(conn, c, d);
    if (how === 'pushed') c.pushed = true;
    if (!groups.has(source)) groups.set(source, []);
    groups.get(source).push(c);
    // Source rule 23: nothing a doc names is pushed to a source that reads it.
    if (conn.follows_names) for (const named of this.#names(conn, id, d)) this.#gather_pushed(conn, named, walk, source);
  }

  // A member or a pushed referent: none is sent twice, or pushed back after its `unsub`.
  /** @param {Connection} conn @param {DocId} id @param {Walk} walk @param {HubSource} [from] as `#gather` takes it */
  #gather_pushed(conn, id, walk, from) {
    if (!conn.subs.has(id) && !conn.released.has(id)) this.#gather(conn, id, 'pushed', walk, from);
  }

  // The ids of the referents of a doc's pushed relations.
  /** @param {Pick<DocRecord, 'kind' | 'data'>} d @returns {Generator<DocId>} */
  *#referents(d) {
    yield* /** @type {Generator<DocId>} */ (pushed_referent_ids({ relations: this.relations[d.kind] ?? {}, data: d.data }));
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

  // The ids named by the docs this connection subscribes, as its sources have them now, its tentative ones included.
  // Each with the source of a doc that names it, one that holds the named doc too when there is one.
  /** @param {Connection} conn @returns {Map<DocId, HubSource>} */
  #named(conn) {
    /** @type {Map<DocId, HubSource>} */
    const ids = new Map();
    for (const sub of conn.subs) {
      const [kind, key] = split(sub);
      const source = this.#source_of(kind, key);
      if (!source) continue;
      const d = source.docs.get(sub);
      const r = source.reserved.get(sub);
      const names = d ? this.#names(conn, sub, d) : conn.reserved_for(r) ? this.#referents(r) : [];
      for (const id of names) if (!ids.get(id)?.docs.has(id)) ids.set(id, source);
    }
    return ids;
  }

  // `#named`, and the ids named by a named doc still to be sent to this connection. A pushed doc is subscribed only
  // when it is sent, and a source can relay before that: `want` can commit, and a tx can be kept (`defer`).
  /** @param {Connection} conn @returns {Map<DocId, HubSource>} */
  #called_for(conn) {
    const ids = this.#named(conn);
    if (!conn.follows_names) return ids;
    // The iteration reaches the ids it adds, so this follows a chain of docs not sent yet.
    for (const [id, from] of ids) {
      if (conn.subs.has(id) || conn.released.has(id)) continue;
      const source = from.docs.has(id) ? from : this.#source_of(...split(id));
      const d = source?.docs.get(id);
      if (!d || source.stale?.(id) || conn.own(source) || !conn.serves(d)) continue;
      for (const next of this.#names(conn, id, d)) if (!ids.get(next)?.docs.has(next)) ids.set(next, source);
    }
    return ids;
  }

  // Releases the missing docs that nothing calls for any more: no doc the connection subscribes or is still to be
  // sent names them, and the tab has no `sub` of them standing or loading.
  /** @param {Connection} conn */
  #drop_unneeded_pushes(conn) {
    const named = this.#called_for(conn);
    for (const id of conn.missing_pushes.keys()) {
      if (named.has(id) || conn.asked.has(id) || conn.turns.has(turn_key('sub', id))) continue;
      conn.missing_pushes.delete(id);
      this.#unwant(conn, id);
    }
    // An explicit read can still want the row, independently of this list's delivery.
    for (const source of this.sources) source.reconsider?.(conn);
  }

  // Runs `send`, and writes what it sent only once the connections' records say what that is. A write can bring on
  // a commit: its `tx` is then fitted to those records, and goes out behind what they say was sent. A connection
  // whose write fails is closed, and the others are still written to.
  /** @param {() => void} send */
  hold_writes(send) {
    this.holding++;
    try { send(); }
    finally {
      this.holding--;
      if (!this.holding) {
        const conns = [...this.unwritten];
        this.unwritten.clear();
        for (const conn of conns) {
          try { conn.write_queued(); } catch (e) { this.#write_failed(conn, e); }
        }
      }
    }
  }

  // One tx per owner, a pushed doc's before that of the doc that names it. An owner met twice in a chain has one tx,
  // so this order is not a promise.
  /** @param {Connection} conn @param {Map<HubSource, TxChange[]>} groups */
  #send_groups(conn, groups) {
    // The source counts the connection from now, so another reader's `unsub` does not end the changes of what it
    // shows. Before any send: a send can close the connection.
    if (!conn.closed) for (const [s, changes] of groups) {
      for (const c of changes) if (!c.gone) s.want?.(c.kind, c.key, conn);
    }
    this.hold_writes(() => {
      for (const [s, changes] of [...groups].reverse()) {
        if (!changes.length) continue;
        const tx = tx_of(s, changes);
        conn.tell_upstream(s);
        tx.changes = changes.map((c) => this.ledger.others_flux(conn, s, c));
        this.#send(conn, tx);
        for (const c of changes) if (c.append?.more) this.#send_parts(conn, id_of(c.kind, c.key));
      }
    });
  }

  // Sends connections their view of a doc's marks when the owner committed nothing. It goes at the version the
  // connection was sent the doc at, where a tab replaces the marks alone (wire rule 2). A connection that holds
  // none of this run is sent the doc whole later.
  /** @param {HubSource} source @param {Kind} kind @param {Key} key @param {Connection[]} connections */
  #send_flux(source, kind, key, connections) {
    const id = id_of(kind, key);
    const d = source.docs.get(id);
    if (!d) return;
    for (const conn of connections) {
      const h = conn.held.get(id);
      if (conn.closed || conn.quiet || conn.own(source) || !conn.subs.has(id) || h?.ver_base !== source.ver_base) continue;
      const change = this.ledger.others_flux(conn, source, { kind, key, flux: d.fields.flux ?? null });
      conn.tell_upstream(source);
      conn.deliver(tx_of(source, [change], h));
    }
  }

  // Sends a `tx`, first noting on the connection what it brings. The ones that pass on a `not_live` or marks
  // alone, at the version held, are delivered without this.
  /** @param {Connection} conn @param {TxMessage} tx */
  #send(conn, tx) {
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
      conn.held.set(id, has_data ? held_at(tx.owner, tx) : NO_DATA);
    }
    conn.deliver(tx);
    for (const c of tx.changes) {
      if (!c.append && !('data' in c) && !c.gone) continue;
      const { commits } = conn.parts.get(id_of(c.kind, c.key)) ?? {};
      if (commits) for (const [version, part] of commits) {
        const same_stream = c.append?.stream === part.stream;
        if (same_stream && part.end > c.append.end) continue;
        commits.delete(version);
        part.resolve(same_stream ? 'sent' : 'released');
      }
    }
  }

  // A tab drops a second change of a doc at one `ver_g` (wire rule 2), so a doc a tx changes more than once goes as
  // one change: as its source holds it after the tx, or `gone`.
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
      if (d) c = this.#with_fields(/** @type {TxChange} */ ({ kind, key, ...(unreadable(d) ? {} : { data: d.data }) }), d);
      const by = ch.by ?? before.by;
      out.set(id, by === undefined ? c : { ...c, by });
    }
    return [...out.values()];
  }

  // Fits a change `c` of a doc, made at `ver_base`, to what the connection holds: the source's words where they say
  // enough, else the doc whole.
  /** @param {Connection} conn @param {HubSource} source @param {TxChange} c @param {string} ver_base @param {Walk} walk */
  #fit(conn, source, c, ver_base, walk) {
    const id = id_of(c.kind, c.key);
    const d = source.docs.get(id);
    const held = conn.held.get(id);
    const marked = conn.marked.has(id);
    const whole = () => { delete c.patch; delete c.base; c.data = d.data; this.#with_fields(c, d); };
    // A patch goes out on the version the connection holds, else as the whole doc, which is always enough.
    if ('patch' in c && !marked && held && held.ver_base === ver_base && held.ver_g >= c.base) c.base = held.ver_g;
    // So does a change with no body, over a version of another source or run.
    else if ('patch' in c || (is_bodyless(c) && held && held.ver_base !== ver_base)) whole();
    // Fields the tab holds from another source, whichever its run, or from none, do not describe this data.
    else if ('data' in c && d && (marked || held?.owner !== source.owner)) this.#with_fields(c, d);
    // An append goes out from where this connection was sent the stream (rule 19). A continuation waits
    // for a buffered write even if the transfer of the earlier parts already ended.
    const sent = conn.streams.get(id);
    if (c.append && !('data' in c)) {
      if (conn.parts.has(id) || (conn.drained_fn && conn.buffered_fn && sent?.stream === c.append.stream && stream_holds(d.stream, sent.end))) {
        walk.continuations.add(id);
        delete c.append;
      } else if (sent?.stream !== c.append.stream || sent.end !== c.append.at) whole();
    }
    if ('data' in c) { delete c.append; this.#with_stream(conn, c, d); }
    else if (c.append) c.append = stream_part(d.stream, sent.end, this);
  }

  /**
   * Sends a source's committed transaction to every connection, cut down to the docs it subscribes. With them go,
   * as pushed docs, what a change here names, a doc this tx made or changed that a subscribed doc names, and one it
   * made that the tab asked for itself. The concept has the forms a change takes for what a connection holds.
   * @param {HubSource} source
   * @param {TxMessage} tx
   * @param {Connection[]} [connections] those a source sends what it kept from them or owes them. A
   *   removal among it was relayed to every connection before. Without them, the tx is a new one.
   */
  relay(source, tx, connections) {
    this.#follow_views(source, tx.changes);
    // Before `#one_per_doc` drops the `gone` of a doc made anew. Only for a new tx: an edit made since a removal was
    // first relayed is one of the doc made again.
    if (!connections) for (const ch of tx.changes) {
      const id = id_of(ch.kind, ch.key);
      if (ch.gone) this.ledger.forget_edits(source, id);
    }
    const appends = new Map(tx.changes.filter((c) => c.append).map((c) => [id_of(c.kind, c.key), c.append]));
    tx = { ...tx, changes: this.#one_per_doc(source, tx.changes) };
    const by = new Map(tx.changes.filter((ch) => 'by' in ch).map((ch) => [id_of(ch.kind, ch.key), ch.by]));
    const out = [];
    for (const conn of connections ?? [...this.conns]) {
      if (conn.closed || conn.quiet || conn.own(source)) continue;
      // A connection waiting for an earlier tx receives later changes in that same delivery.
      if (source.defer?.(conn, tx)) continue;
      const walk = new_walk();
      /** @type {TxChange[]} */
      const changes = [];
      walk.groups.set(source, changes);
      /** @type {TxChange[]} those of `changes`, and those left wholly to a stream's parts */
      const fitted = [];
      const held_elsewhere = [];
      /** @type {TxChange[]} the changes of docs with no data, which are not sent */
      const withheld = [];
      for (const ch of tx.changes) {
        const id = id_of(ch.kind, ch.key);
        if (!conn.subs.has(id)) continue;
        if (ch.gone && this.#stays(conn, source, id)) { held_elsewhere.push(id); continue; }
        const d = source.docs.get(id);
        // A doc that gained a stream leaves a reading source (source.md, *Left out*).
        const c = !conn.serves(d) ? { kind: ch.kind, key: ch.key, gone: true, ...('by' in ch ? { by: ch.by } : {}) } : { ...ch };
        if (is_bodyless(c) && unreadable(d)) {
          if (c.not_live) walk.unread.push([source, c]);
          withheld.push(c);
          continue;
        }
        this.#fit(conn, source, c, tx.ver_base, walk);
        walk.seen.add(id);
        fitted.push(c);
        // Nothing is left of a change that was only an append its parts will bring.
        if (Object.keys(c).some((f) => f !== 'kind' && f !== 'key' && f !== 'by')) changes.push(c);
      }
      const direct = changes.length;
      // While a `sub` of the doc is open, its data goes with the list and the fields: the tab may have lost a change
      // of those, and would drop the doc sent again at this version (wire rule 2). Done before what the changes name
      // is gathered, since a list sent here brings its members (rule 6).
      const open = new Set(conn.open_subs.values());
      for (const c of fitted) {
        const id = id_of(c.kind, c.key);
        if ('data' in c && open.has(id)) this.#with_fields(c, source.docs.get(id));
      }
      for (const id of held_elsewhere) this.#gather_holder(conn, id, walk);
      let named = null; // what this connection's subscribed docs name, worked out when first needed
      for (const ch of tx.changes) {
        const id = id_of(ch.kind, ch.key);
        if (ch.gone || conn.subs.has(id) || conn.released.has(id)) continue;
        const from = conn.follows_names ? (named ??= this.#named(conn)).get(id) : undefined;
        if (from || conn.asked.has(id)) this.#gather(conn, id, 'pushed', walk, from);
      }
      for (const c of fitted) {
        if (c.gone || !conn.follows_names) continue;
        const parent = id_of(c.kind, c.key);
        if (!conn.without_members.has(parent)) for (const member of this.#members(c)) this.#gather_pushed(conn, member, walk, source);
        const d = source.docs.get(parent);
        if (d) for (const id of this.#referents(d)) this.#gather_pushed(conn, id, walk, source);
      }
      // The members a list without data comes to name are pushed too, though the change is not sent (rule 6).
      for (const c of withheld) {
        if (!conn.follows_names || conn.without_members.has(id_of(c.kind, c.key))) continue;
        for (const member of this.#members(c)) this.#gather_pushed(conn, member, walk, source);
      }
      // A doc this tx made or changed and a change here names keeps the tx's `by`.
      for (const c of changes.slice(direct)) if (by.has(id_of(c.kind, c.key))) c.by = by.get(id_of(c.kind, c.key));
      if (walk.waits.length && source.defer?.(conn, tx, walk.waits)) continue;
      out.push([conn, walk]);
    }
    const outer = this.relaying;
    this.relaying = true;
    try {
      const version = version_key(tx);
      this.hold_writes(() => {
        for (const [conn, { groups, unread, continuations }] of out) {
          for (const [s, c] of unread) this.unread(s, c, conn);
          if (conn.closed) continue;
          this.#send_groups(conn, groups);
          for (const id of continuations) this.#send_parts(conn, id);
          for (const [id, append] of appends) {
            if (!conn.subs.has(id)) continue;
            const parts = conn.parts.get(id);
            const sent = conn.streams.get(id);
            if (!parts || sent?.stream !== append.stream || sent.end >= append.end) continue;
            const { promise, resolve } = /** @type {PromiseWithResolvers<AppendOutcome>} */ (Promise.withResolvers());
            parts.commits.set(version, { stream: append.stream, end: append.end, done: promise, resolve });
          }
        }
      });
    } finally { this.relaying = outer; }
    // A changed doc may no longer name one still missing. After every send: a release can make a source relay.
    if (!tx.changes.some((ch) => ch.gone || 'members' in ch || 'data' in ch || 'patch' in ch)) return;
    for (const [conn] of out) if (!conn.closed && conn.missing_pushes.size) this.#drop_unneeded_pushes(conn);
  }
}

// A doc with no data, or one its source answered a resume of as unreadable: what is held of it goes to nobody
// (wire rule 5).
/** @param {DocRecord} d */
function unreadable(d) { return d.data === undefined || d.unread === true; }

// Whether a change brings fields alone.
/** @param {TxChange} c */
function is_bodyless(c) { return !('data' in c) && !('patch' in c) && !c.gone; }

// Throws when one of two sources reserved a doc the other holds or reserved.
/** @param {HubSource} a @param {HubSource} b */
function refuse_reserved(a, b) {
  const taken = [...a.reserved.keys()].find((id) => b.docs.has(id) || b.reserved.has(id)) ?? [...b.reserved.keys()].find((id) => a.docs.has(id));
  if (taken) throw new Error(`${b.owner} joins ${a.owner} on a hub, and ${taken} is reserved for a tentative doc`);
}

/** @param {unknown} e @param {...unknown} context */
function logged_error_of(e, ...context) {
  const error = error_of(e);
  if (error.class === 'internal') console.error('gad hub:', e, ...context);
  return error;
}

/** @param {unknown} e @returns {WireError} */
function error_of(e) {
  try {
    if (e instanceof Refusal) {
      const { class: kind, why } = e;
      if (ERROR_CLASSES.includes(kind) && typeof why === 'string') return { class: kind, why };
    }
    return { class: 'internal', why: String(/** @type {{message?: unknown} | null | undefined} */ (e)?.message || e) };
  } catch { return { class: 'internal', why: 'unprintable error' }; }
}
