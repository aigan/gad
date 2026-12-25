// Gad's hub: the server half of the wire protocol (protocol/wire.md). `Hub` is
// what a tab talks to: connections that are answered and fed the sources'
// transactions, filtered to what each connection subscribes. `Source` is an
// in-memory owner: it holds docs, numbers its transactions, runs the kinds'
// actions and keeps presence and flux, so client and source behaviour can be
// proven, and examples run, in one process. A source in another process is a
// `RemoteSource` (gad/hub-source.mjs), which the hub reads the same way: its
// docs are what that owner sent over the source hop (protocol/source.md).
// guide/stack.html shows where the hub and its sources sit among Gad's parts;
// guide/03-source-hub-link.html and guide/05-two-tabs.html show them running.
//
// @tt-about memory-hub
import { merge_patch, wire_id, parse_wire_id, UPDATING_AFTER_MS } from './doc.mjs';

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
/** @typedef {Ref & {data: DocData | undefined, members: Ref[] | null, appended?: unknown[]}} WorkDoc A doc as a transaction has it. */
/**
 * @typedef {Ref & {created?: {data: DocData, members: null, held: boolean}, patches: Patch[], members?: Ref[],
 *   appended?: unknown[], removed?: boolean}} WorkEntry What a transaction changes of one doc. `held`: the source
 *   held the doc when `create` was called, one this transaction had removed.
 */
/** @typedef {Readonly<Ref & {data: DocData | undefined, members: Ref[] | null, version: Readonly<Version>}>} DocView */
/** @typedef {{result: unknown, versions: OwnerVersion[], tentative?: Reservation[]}} RunAnswer */
/** @typedef {(this: DocView, params: ActionParams, tx: Tx) => unknown} Action */
/** @typedef {(asked: {actor: Actor, kind: Kind, key: Key, name: string, params: ActionParams, doc: DocView}) => unknown} Handler */
/** @typedef {(asked: {kind: Kind, key: Key, actor: Actor, version: Version | null, client: Connection}) => unknown} Load */
/**
 * @typedef {object} SourceOptions
 * @property {string} owner
 * @property {string} ver_base
 * @property {number} [ver_g]
 * @property {Kind[]} [kinds]
 * @property {(Ref & {data?: DocData, members?: Ref[] | null, stream?: StreamInit, ver_g?: number} & DocFields)[]} [docs]
 * @property {Record<string, Record<string, Action>>} [actions]
 * @property {Record<string, Handler>} [authorize]
 * @property {Load} [load]
 * @property {(item: unknown) => number} [measure]
 */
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
 * @property {(kind: Kind, key: Key, field: Field, value: unknown, actor: Actor) => (void | Promise<unknown>)} flux
 * @property {(kind: Kind, key: Key, actor: Actor, on: boolean) => void} presence
 * @property {(client: object) => void} release
 * @property {(id: DocId) => boolean} [stale] whether the doc held may be older than the version it would be sent at
 * @property {(kind: Kind, key: Key) => void} unreserve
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

/**
 * The doc fields a source sets, each replaced whole and cleared by `null` (wire § A change).
 * @type {readonly (keyof DocFields)[]}
 */
export const DOC_FIELDS = Object.freeze(['flux', 'viewers', 'lock', 'not_live']);
/** A doc's field as it stands, `null` when unset. @param {Pick<DocRecord, 'fields'> | undefined} d @param {keyof DocFields} f */
const field_of = (d, f) => d?.fields[f] ?? null;
// What a change may carry and still leave every version of its doc current (wire rule 11).
const PRESENCE_ONLY = new Set(['kind', 'key', 'flux', 'viewers', 'deriving', 'by']);

const id_of = (/** @type {Kind} */ kind, /** @type {Key} */ key) => /** @type {DocId} */ (wire_id({ kind, key }));
const split = /** @type {(id: DocId) => [Kind, Key]} */ (parse_wire_id);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// A deep-frozen copy, so a source never shares state with its caller.
const freeze = (value) => deep_freeze(structuredClone(value));
function deep_freeze(v) {
  if (v !== null && typeof v === 'object') { for (const x of Object.values(v)) deep_freeze(x); Object.freeze(v); }
  return v;
}

const utf8 = new TextEncoder();

// An append stream as a source holds it: `id` names this run of it, `at` is the offset of its first
// item and each item's `end` the offset after it, in the source's own unit (wire rule 19).
/** @param {StreamInit} init @param {(item: unknown) => number} measure @returns {Stream} */
function new_stream({ id, at = 0, items = [] }, measure) {
  if (typeof id !== 'string' || !id) throw new TypeError('a stream needs an id');
  /** @type {Stream} */
  const st = { id, at, items: [] };
  stream_add(st, items, measure);
  return st;
}

/** @param {Stream} st @param {unknown[]} items @param {(item: unknown) => number} measure */
function stream_add(st, items, measure) {
  let end = stream_end(st);
  for (const item of items) {
    end += measure(item);
    st.items.push({ item: freeze(item), end });
  }
}

/** @param {Stream} st @returns {number} */
const stream_end = (st) => st.items.at(-1)?.end ?? st.at;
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

/** An action's refusal, answered as `{class, why}` (`not_found`, `denied`, `transient` or `internal`). */
export class Refusal extends Error {
  /** @type {ErrorClass} */ class;
  /** @type {string} */ why;

  /** @param {ErrorClass} error_class @param {string} why */
  constructor(error_class, why) {
    super(why);
    this.class = error_class;
    this.why = why;
  }
}

// What an action changes: created, set, re-membered and removed docs, collected
// and committed as one transaction only once the action returns.
class Tx {
  /** @type {Source} */ #source;
  /** @type {Actor} */ #actor;
  /** @type {Map<DocId, WorkEntry>} */ #work = new Map();
  /** @type {Reservation[]} */ #tentative = [];

  /** @param {Source} source @param {Actor} actor */
  constructor(source, actor) { this.#source = source; this.#actor = actor; }

  /**
   * The doc's current state in this transaction: `{kind, key, data, members}`, or undefined.
   * What the transaction changes lies over what the source holds now.
   * @param {Ref} ref
   * @returns {WorkDoc | undefined}
   */
  get(ref) {
    const id = id_of(ref.kind, ref.key);
    const w = this.#work.get(id);
    if (w?.removed) return undefined;
    const d = w?.created ?? this.#source.docs.get(id);
    if (!d) return undefined;
    const data = /** @type {DocData | undefined} */ ((w?.patches ?? []).reduce((held, patch) => merge_patch(held, patch), d.data));
    /** @type {WorkDoc} */
    const doc = { kind: ref.kind, key: ref.key, data, members: w?.members ?? d.members };
    if (w?.appended) doc.appended = w.appended;
    return doc;
  }

  /**
   * A new doc of `kind` with `data`; the key is the source's next unless given. Returns `{kind, key}`.
   * @param {Kind} kind
   * @param {DocData} data
   * @param {Key} [key]
   * @returns {Ref}
   */
  create(kind, data, key = this.#source.new_key(kind)) {
    if (this.get({ kind, key })) throw new Refusal('denied', `${kind} ${key} exists`);
    const reserved = this.#source.reserved.get(id_of(kind, key));
    if (reserved && reserved.actor !== this.#actor) throw new Refusal('denied', `${kind} ${key} is reserved`);
    const held = this.#source.docs.has(id_of(kind, key));
    this.#work.set(id_of(kind, key), { kind, key, created: { data: freeze(data), members: null, held }, patches: [] });
    return { kind, key };
  }

  /**
   * Reserves a tentative doc of `kind` for the client that sent this action: a
   * doc of that kind with its permanent key, the source's next, and `data` to
   * show meanwhile. Only that client is sent it, and the source does not hold it
   * as stored until an action creates it with `create(kind, data, key)` under
   * the same key. Returns `{kind, key}`.
   * @param {Kind} kind
   * @param {DocData} [data]
   * @returns {Ref}
   */
  tentative(kind, data = {}) {
    const ref = { kind, key: this.#source.new_key(kind) };
    this.#tentative.push({ ...ref, data: freeze(data) });
    return ref;
  }

  /** The docs this transaction reserved, `[{kind, key, data}]`. */
  reservations() { return [...this.#tentative]; }

  /**
   * Merges `patch` into the doc's data (RFC 7396: `null` deletes a key). The patch is kept, and
   * merged into what the source holds when the transaction is committed.
   * @param {Ref} ref
   * @param {Patch} patch
   */
  set(ref, patch) {
    this.#entry(ref).patches.push(freeze(patch));
  }

  /**
   * Replaces a collection's members, `[{kind, key}, …]`.
   * @param {Ref} ref
   * @param {Ref[]} list
   */
  members(ref, list) {
    this.#entry(ref).members = freeze(list.map(({ kind, key }) => ({ kind, key })));
  }

  /**
   * Adds `items` to the end of the doc's stream (wire rule 19).
   * @param {Ref} ref
   * @param {unknown[]} items
   */
  append(ref, items) {
    const w = this.#entry(ref);
    w.appended = [...(w.appended ?? []), ...items];
  }

  /** Removes the doc; tabs holding it get it `gone`. @param {Ref} ref */
  remove(ref) {
    const { kind, key } = this.#must(ref);
    const id = id_of(kind, key);
    const created = this.#work.get(id)?.created;
    // A doc this transaction made where none was leaves nothing to remove.
    if (created && !created.held) this.#work.delete(id);
    else this.#work.set(id, { kind, key, patches: [], removed: true });
  }

  /** @param {Ref} ref @returns {WorkDoc} */
  #must(ref) {
    const cur = this.get(ref);
    if (!cur) throw new Refusal('not_found', `no ${ref.kind} ${ref.key}`);
    return cur;
  }

  // The entry this transaction changes a doc through, made at its first change.
  /** @param {Ref} ref @returns {WorkEntry} */
  #entry(ref) {
    const { kind, key } = this.#must(ref);
    const id = id_of(kind, key);
    let w = this.#work.get(id);
    if (!w) this.#work.set(id, (w = { kind, key, patches: [] }));
    return w;
  }

  // The wire changes this transaction makes, each attributed to `by`.
  /** @param {Actor} by @returns {Change[]} */
  changes(by) {
    /** @type {Change[]} */
    const out = [];
    for (const [id, w] of this.#work) {
      const d = this.#source.docs.get(id);
      if (w.removed) { if (d) out.push({ kind: w.kind, key: w.key, gone: true, by }); continue; }
      // Another run made it while this one waited: `create` refuses a doc that exists.
      if (w.created && !w.created.held && d) throw new Refusal('denied', `${w.kind} ${w.key} exists`);
      // A doc removed while the action ran is not made anew.
      const now = d || w.created ? this.get(w) : undefined;
      if (!now) throw new Refusal('not_found', `no ${w.kind} ${w.key}`);
      if (d && w.created) {
        // Removed and created anew: a new doc, which keeps no field, member or stream of the one it replaces.
        out.push({ kind: w.kind, key: w.key, gone: true, by }, { kind: w.kind, key: w.key, data: now.data,
          ...(now.members || d.members ? { members: now.members } : {}), ...(w.appended?.length ? { append: w.appended } : {}), by });
        continue;
      }
      /** @type {Change} */
      const c = { kind: w.kind, key: w.key };
      if (!d || !same(d.data, now.data)) c.data = now.data;
      if (now.members !== (d?.members ?? null) && !same(now.members, d?.members ?? null)) c.members = now.members;
      if (w.appended?.length) c.append = w.appended;
      if (Object.keys(c).length > 2) out.push({ ...c, by });
    }
    return out;
  }
}

const BUILTIN = Object.freeze({
  /**
   * Every kind's `set`: merges the params into the data.
   * @this {DocView}
   * @param {ActionParams} params
   * @param {Tx} tx
   */
  set(params, tx) { tx.set(this, params); },
});

/** How many answered request keys a source keeps (wire rule 16): far more than reconnects take. */
export const KEEP_REQS = 10_000;
/** How long a request is open before its hub says `working`, and how often it says so again (ms; wire rule 18). */
export const WORKING_MS = 20_000;
/** The most bytes of items, as JSON, a hub sends of a stream in one part (wire rule 20). */
export const PART_BYTES = 64 * 1024;
// The most bytes a connection's transport may hold unsent: the message limit of wire.md § Transport,
// so the largest message sent to an idle tab stays within it.
export const MAX_BUFFERED = 16 * 1024 * 1024;

/**
 * An in-memory owner. `docs` are `{kind, key, data, members?, stream?, ver_g?, …fields}`,
 * `stream` being `{id, at?, items}`: an append stream (wire rule 19), whose
 * offsets count what `measure(item)` returns for each item, 1 by default, so
 * they are row numbers; a source that tails a file measures bytes.
 * `actions` are `{kind: {name(params, tx)}}`, called with a frozen view of the
 * doc as `this`. `authorize` are the handlers by kind, `{kind: handler}`: an
 * action runs only when `handler({actor, kind, key, name, params, doc})` of its
 * doc's kind returns `true`. A string it returns is the reason of the refusal,
 * and a kind with no handler is refused, so a source given no handlers refuses
 * every action. A handler answers at once: a promise is not `true`. `load({kind, key, actor, version, client})` makes a
 * `sub` slow, as a source that has to read the doc first: a hub answers the
 * `sub` of one of this source's docs only once the promise it returns has
 * settled, with the doc as it is then, and answers `nosub` when it rejects (a
 * `Refusal` gives the class). After `not_found` the `sub` stands, and the doc is sent when it is made; after
 * any other class it does not. Returning anything but a promise waits for nothing.
 * `reserved` holds the tentative docs, `id → {kind, key, data, actor, client}`:
 * each reserved by an action (`tx.tentative`) for the one client that sent it,
 * and never among `docs`, so no other reader is answered for it.
 */
export class Source {
  /** @type {string} */ owner;
  /** @type {string} */ ver_base;
  /** @type {number} */ ver_g;
  /** @type {Record<string, Record<string, Action>>} */ actions;
  /** @type {Record<string, Handler>} */ authorize;
  /** @type {Load | undefined} */ load;
  /** @type {(item: unknown) => number} */ measure;
  /** @type {{why: string} | null} */ unreachable;
  /** @type {Set<Kind>} */ kinds;
  /** @type {Map<DocId, DocRecord>} */ docs;
  /** @type {Set<Hub>} */ hubs;
  /** @type {number} */ keys;
  /** @type {Map<DocId, Map<Actor, number>>} */ viewing;
  /** @type {Map<DocId, NonNullable<DocFields['flux']>>} */ fluxes;
  /** @type {Set<DocId>} */ pending;
  /** @type {Map<DocId, Reservation>} */ reserved;
  /** @type {Map<string, Promise<RunAnswer>>} */ done;

  /** @param {SourceOptions} options */
  constructor({ owner, ver_base, ver_g = 0, kinds = [], docs = [], actions = {}, authorize, load, measure = () => 1 }) {
    if (typeof owner !== 'string' || typeof ver_base !== 'string') throw new TypeError('a source needs an owner and a ver_base');
    if (authorize !== undefined && (authorize === null || typeof authorize !== 'object')) throw new TypeError('authorize is the handlers by kind: {kind: handler}');
    this.owner = owner;
    this.ver_base = ver_base;
    this.ver_g = ver_g;
    this.actions = actions;
    this.authorize = authorize ?? {};
    this.load = load;
    this.measure = measure;
    this.unreachable = null; // `{why}` while a hub cannot reach this owner (wire rule 21): never, for a source in the hub's process
    this.kinds = new Set(kinds);
    this.docs = new Map();
    this.hubs = new Set();
    this.keys = 0;
    this.viewing = new Map(); // doc id → Map(actor → count)
    this.fluxes = new Map(); // doc id → {field: {by, value}}
    this.pending = new Set(); // doc ids whose presence or flux changed since the last commit
    this.reserved = new Map(); // doc id → {kind, key, data, actor, client}: tentative docs, never in `docs`
    this.done = new Map(); // actor + req → the answer of that run, or the run in progress (wire rule 16)
    for (const d of docs) {
      const fields = Object.fromEntries(DOC_FIELDS.filter((f) => f in d).map((f) => [f, freeze(d[f])]));
      this.docs.set(id_of(d.kind, d.key), { kind: d.kind, key: d.key, data: freeze(d.data), members: freeze(d.members ?? null),
        fields, ver_g: d.ver_g ?? ver_g, data_g: d.ver_g ?? ver_g, stream: d.stream ? new_stream(d.stream, measure) : null });
      if (fields.flux) this.fluxes.set(id_of(d.kind, d.key), fields.flux);
      this.kinds.add(d.kind);
    }
  }

  /** The next generated key for `kind` that no doc holds and none is reserved under. @param {Kind} kind @returns {Key} */
  new_key(kind) {
    let key;
    do key = /** @type {Key} */ (`${kind}-${++this.keys}`);
    while (this.docs.has(id_of(kind, key)) || this.reserved.has(id_of(kind, key)));
    return key;
  }

  /** The doc's frozen view: `{kind, key, data, members, version}`. @param {Kind} kind @param {Key} key @returns {DocView | undefined} */
  view(kind, key) {
    const d = this.docs.get(id_of(kind, key));
    return d && Object.freeze({ kind, key, data: d.data, members: d.members, version: Object.freeze({ ver_base: this.ver_base, ver_g: d.ver_g }) });
  }

  /**
   * Commits one transaction of wire-form changes (`data`, `patch` or `gone`, and
   * the fields), with any pending presence and flux, and publishes it to every
   * attached hub. A change's `append: [item, …]` adds items to the doc's
   * stream, and `stream: {id, at?, items}` starts its stream over under a new
   * id, as a truncated or rotated log does; neither goes with a `patch`. Returns its `{owner, ver_base, ver_g}`, or null when there was
   * nothing to commit. A batch with a change that cannot apply throws and commits nothing: the docs,
   * `ver_g` and the pending presence and flux stay as they were, and no hub is sent a `tx`.
   * @param {Change[]} [changes]
   * @param {{ver_g?: number}} [opts]
   * @returns {OwnerVersion | null}
   */
  commit(changes = [], { ver_g } = {}) {
    changes = this.#with_pending(changes);
    if (!changes.length) { this.pending.clear(); return null; }
    const g = ver_g ?? this.ver_g + 1;
    if (!(g > this.ver_g)) throw new RangeError(`${this.owner} commits ver_g ${g} after ${this.ver_g}`);
    // Each doc the batch touches is changed in a copy, and `undo` keeps the record it replaced and
    // its stream's length, so a change that throws puts every doc back as it was.
    /** @type {Map<DocId, {rec?: DocRecord, len?: number}>} */
    const undo = new Map();
    /** @type {{kind: Kind, id: DocId}[]} */
    const created = [];
    let out;
    try {
      out = changes.map((ch) => this.#apply(ch, g, undo, created));
    } catch (e) {
      for (const [id, { rec, len }] of undo) {
        if (rec) this.docs.set(id, rec); else this.docs.delete(id);
        if (rec?.stream) rec.stream.items.length = len;
      }
      throw e;
    }
    this.ver_g = g;
    this.pending.clear();
    for (const { kind, id } of created) {
      this.kinds.add(kind);
      // A tentative doc that is created is stored: its reservation ends, under the same key.
      this.reserved.delete(id);
    }
    const tx = { type: 'tx', owner: this.owner, ver_base: this.ver_base, ver_g: g, changes: out };
    for (const hub of this.hubs) hub.relay(this, tx);
    return { owner: this.owner, ver_base: this.ver_base, ver_g: g };
  }

  /**
   * @param {Change} ch
   * @param {number} g
   * @param {Map<DocId, {rec?: DocRecord, len?: number}>} undo
   * @param {{kind: Kind, id: DocId}[]} created
   * @returns {TxChange}
   */
  #apply(ch, g, undo, created) {
    const id = id_of(ch.kind, ch.key);
    let d = this.docs.get(id);
    if (!undo.has(id)) undo.set(id, { rec: d, len: d?.stream?.items.length });
    /** @type {TxChange} */
    const c = { kind: ch.kind, key: ch.key };
    if (ch.gone) {
      if (!d) throw new Error(`${this.owner} removes ${id}, which it does not have`);
      this.docs.delete(id);
      c.gone = true;
    } else {
      if (('append' in ch || 'stream' in ch) && 'patch' in ch) throw new Error(`${this.owner} appends to ${id} beside a patch`);
      if (!('data' in ch) && d?.data === undefined && ('patch' in ch || 'append' in ch || 'stream' in ch)) throw new Error(`${this.owner} changes ${id}, which has no data, by patch or stream`);
      if (!d) {
        if (!('data' in ch) && !ch.not_live) throw new Error(`${this.owner} changes ${id}, which it does not have, without data or not_live`);
        d = { kind: ch.kind, key: ch.key, data: undefined, members: null, fields: {}, ver_g: g, data_g: g, stream: null };
        created.push({ kind: ch.kind, id });
      } else if (d === undo.get(id).rec) d = { ...d, fields: { ...d.fields } };
      this.docs.set(id, d);
      const unread = d.data === undefined && !!undo.get(id).rec; // made earlier without data
      if ('data' in ch) c.data = d.data = freeze(ch.data);
      else if ('patch' in ch) {
        c.patch = freeze(ch.patch);
        c.base = d.ver_g;
        d.data = merge_patch(d.data, c.patch);
      }
      if ('stream' in ch) {
        // The stream starts over: the doc goes out whole, since no tab's offset holds in the new one.
        d.stream = new_stream(ch.stream, this.measure);
        c.data = d.data;
        c.append = { stream: d.stream.id, at: d.stream.at, end: stream_end(d.stream), items: d.stream.items.map((x) => x.item) };
      } else if ('append' in ch) {
        if (!d.stream) throw new Error(`${this.owner} appends to ${id}, which has no stream`);
        const at = stream_end(d.stream);
        const from = d.stream.items.length;
        stream_add(d.stream, ch.append, this.measure);
        c.append = { stream: d.stream.id, at, end: stream_end(d.stream), items: d.stream.items.slice(from).map((x) => x.item) };
      }
      if ('members' in ch) c.members = d.members = freeze(ch.members);
      for (const f of DOC_FIELDS) if (f in ch) c[f] = d.fields[f] = freeze(ch[f]);
      // The first data of a doc made without any goes whole: a reader told only its `not_live` holds no field.
      if (unread && 'data' in ch) for (const f of DOC_FIELDS) c[f] = field_of(d, f);
      // Deriving is no kept field: the doc is deriving while its last change said so.
      d.deriving = ch.deriving === true;
      if (d.deriving) c.deriving = true;
      d.ver_g = g;
      // Presence and flux say what other tabs do, not what the doc is: they leave an action's version current.
      if (!Object.keys(ch).every((f) => PRESENCE_ONLY.has(f))) d.data_g = g;
    }
    if ('by' in ch) c.by = ch.by;
    return c;
  }

  // Presence and flux ride on the next commit, one change per doc.
  /** @param {Change[]} changes @returns {Change[]} */
  #with_pending(changes) {
    const out = changes.map((c) => ({ ...c }));
    // A doc this batch makes, also one it removes first, takes up those who looked at it before it was there.
    const ids = new Set(this.pending);
    /** @type {Map<DocId, Change | null>} the change that makes the doc, null while the batch has it removed */
    const made = new Map();
    for (const c of out) {
      const id = id_of(c.kind, c.key);
      if (c.gone) made.set(id, null);
      else if (made.has(id) ? made.get(id) === null : !this.docs.has(id)) {
        made.set(id, c);
        if (this.viewing.has(id)) ids.add(id);
      }
    }
    for (const id of ids) {
      const maker = made.get(id);
      const d = maker ? undefined : this.docs.get(id);
      const c = maker ?? out.find((x) => id_of(x.kind, x.key) === id);
      if (!d && !c) continue;
      const { viewers, flux } = this.#present(id);
      /** @type {Pick<DocFields, 'viewers' | 'flux'>} */
      const fields = {};
      if (!same(viewers, field_of(d, 'viewers'))) fields.viewers = viewers;
      if (d && !same(flux, field_of(d, 'flux'))) fields.flux = flux;
      if (!Object.keys(fields).length) continue;
      if (c) Object.assign(c, { ...fields, ...c });
      else out.push({ kind: d.kind, key: d.key, ...fields, ...(d.deriving ? { deriving: true } : {}) });
    }
    // `commit` clears the pending set once the batch is applied: a rejected one keeps it.
    return out;
  }

  // A doc's viewers and flux as they stand now, published or still pending.
  /** @param {DocId} id @returns {Required<Pick<DocFields, 'viewers' | 'flux'>>} */
  #present(id) { return { viewers: this.#viewers(id), flux: this.fluxes.get(id) ?? null }; }

  /** @param {DocId} id @returns {Actor[] | null} */
  #viewers(id) {
    const actors = [...(this.viewing.get(id) ?? new Map()).entries()].filter(([, n]) => n > 0).map(([a]) => a).sort();
    return actors.length ? actors : null;
  }

  /** Commits pending presence and flux, if any changed a doc. */
  commit_pending() { return this.pending.size ? this.commit([]) : null; }

  /**
   * `actor` starts (`on`) or stops looking at a doc; published with the next commit.
   * @param {Kind} kind
   * @param {Key} key
   * @param {Actor} actor
   * @param {boolean} on
   */
  presence(kind, key, actor, on) {
    const id = id_of(kind, key);
    /** @type {Map<Actor, number>} */
    const m = this.viewing.get(id) ?? new Map();
    m.set(actor, Math.max(0, (m.get(actor) ?? 0) + (on ? 1 : -1)));
    this.viewing.set(id, m);
    this.pending.add(id);
  }

  /**
   * `actor` is about to change `field` to `value`, or (`value` undefined) takes that back, which
   * also clears the mark of a doc removed since.
   * @param {Kind} kind
   * @param {Key} key
   * @param {Field} field
   * @param {unknown} value
   * @param {Actor} actor
   */
  flux(kind, key, field, value, actor) {
    const id = id_of(kind, key);
    if (value !== undefined && !this.docs.has(id)) throw new Refusal('not_found', `no ${kind} ${key}`);
    const map = { ...(this.fluxes.get(id) ?? {}) };
    if (value === undefined) delete map[field]; else map[field] = { by: actor, value };
    if (Object.keys(map).length) this.fluxes.set(id, map); else this.fluxes.delete(id);
    this.pending.add(id);
  }

  /**
   * The owner starts again under `ver_base`: every doc is published anew in its first transaction,
   * with the presence and flux still pending, and each tentative doc is sent again to the client it is reserved for.
   * @param {string} ver_base
   */
  restart(ver_base) {
    this.ver_base = ver_base;
    this.ver_g = 0;
    const all = [...this.docs.values()].map((d) => ({ kind: d.kind, key: d.key, ...(d.data === undefined ? {} : { data: d.data }),
      ...(d.members ? { members: d.members } : {}), ...d.fields,
      ...(this.pending.has(id_of(d.kind, d.key)) ? this.#present(id_of(d.kind, d.key)) : {}) }));
    const version = this.commit(all);
    for (const r of this.reserved.values()) for (const hub of this.hubs) hub.tentative(this, r);
    return version;
  }

  // Reserving and releasing each take a `ver_g` and publish nothing: a `gone` that later answers a
  // resume of the tentative doc is then above the version it was sent at, so a tab applies it (rule 2).
  /** @param {Reservation[]} list @param {Actor} actor @param {object} [client] */
  #reserve(list, actor, client) {
    for (const t of list) this.reserved.set(id_of(t.kind, t.key), { ...t, actor, client });
    this.ver_g++;
  }

  /** Ends every reservation of `client`, as when its connection closes: nobody added those docs. @param {object} client */
  release(client) {
    let any = false;
    for (const [id, r] of this.reserved) if (r.client === client) { this.reserved.delete(id); any = true; }
    if (any) this.ver_g++;
  }

  /** Ends the reservation of one tentative doc. @param {Kind} kind @param {Key} key */
  unreserve(kind, key) {
    if (this.reserved.delete(id_of(kind, key))) this.ver_g++;
  }

  /**
   * Runs action `name` on a doc for `actor`, decided against `version`.
   * Refuses a doc it does not have (`not_found`), an older version (`denied`: older than the doc's
   * last change other than its flux and viewers, wire rule 11)
   * and an action the handler of its kind does not allow (`denied`). A dry run, and an action that
   * changes nothing, commit nothing. Resolves with `{result, versions}`.
   * With `req`, a run of the same actor and `req` happens once: a repeat gets
   * the first run's answer, or waits for it (wire rule 16). A refusal and a
   * dry run keep nothing, since they changed nothing. Memory has no separate
   * commit to join, so the key is kept with the run itself. An action that
   * returns no promise has run and committed when this returns, so actions
   * that reach the source together run in the order they came, each on what
   * the one before committed. One that waits commits when it ends, and others
   * run meanwhile. `client` is whoever the docs the action reserves
   * (`tx.tentative`) are for, an opaque token: a hub gives its connection. The
   * answer lists them as `tentative: [{kind, key, data}]` when it reserved any. A run that reserved
   * and changed nothing keeps no `req` either: sent again, it reserves anew.
   * @param {string} name
   * @param {Kind} kind
   * @param {Key} key
   * @param {ActionParams} [params]
   * @param {{actor: Actor, version?: Version | null, req?: string, client?: object}} opts
   * @returns {Promise<RunAnswer>}
   */
  run(name, kind, key, params = {}, { actor, version = null, req, client }) {
    if (req === undefined || params.dry_run === true) return this.#run(name, kind, key, params, actor, version, client);
    const k = `${actor}\n${req}`;
    const had = this.done.get(k);
    if (had) return had;
    const run = this.#run(name, kind, key, params, actor, version, client);
    this.done.set(k, run);
    const forget = () => { if (this.done.get(k) === run) this.done.delete(k); };
    run.then((answer) => { if (!answer.versions.length && answer.tentative) forget(); }, forget);
    if (this.done.size > KEEP_REQS) this.done.delete(this.done.keys().next().value);
    return run;
  }

  /**
   * @param {string} name
   * @param {Kind} kind
   * @param {Key} key
   * @param {ActionParams} params
   * @param {Actor} actor
   * @param {Version | null} version
   * @param {object} [client]
   * @returns {Promise<RunAnswer>}
   */
  async #run(name, kind, key, params, actor, version, client) {
    const doc = this.view(kind, key);
    if (!doc) throw new Refusal('not_found', `no ${kind} ${key}`);
    if (doc.data === undefined) throw new Refusal('transient', this.docs.get(id_of(kind, key)).fields.not_live?.why || 'not read');
    if (version && (version.ver_base !== this.ver_base || version.ver_g < this.docs.get(id_of(kind, key)).data_g)) throw new Refusal('denied', 'stale version');
    // Deny by default: only `true` from the kind's own handler lets the action run.
    const handler = Object.hasOwn(this.authorize, kind) ? this.authorize[kind] : undefined;
    const allowed = typeof handler === 'function' ? handler({ actor, kind, key, name, params, doc }) : undefined;
    if (allowed !== true) throw new Refusal('denied', typeof allowed === 'string' && allowed ? allowed : `no handler allows ${kind}.${name}`);
    const fn = (Object.hasOwn(this.actions, kind) && Object.hasOwn(this.actions[kind], name) ? this.actions[kind][name] : undefined)
      ?? (Object.hasOwn(BUILTIN, name) ? BUILTIN[name] : undefined);
    if (!fn) throw new Refusal('not_found', `no action ${kind}.${name}`);
    const tx = new Tx(this, actor);
    // No wait for an action that did not ask for one: a hub starts every action as it arrives
    // (wire rule 17), and one that yielded here would let the next read the doc before this commit.
    const out = fn.call(doc, params, tx);
    const result = typeof out?.then === 'function' ? await out : out;
    const changes = params.dry_run === true ? [] : tx.changes(actor);
    const version_out = changes.length ? this.commit(changes) : null;
    // Reserved only now: a dry run, a refusal and a failure reserve nothing.
    const tentative = params.dry_run === true ? [] : tx.reservations();
    if (tentative.length) this.#reserve(tentative, actor, client);
    return { result, versions: version_out ? [version_out] : [], ...(tentative.length ? { tentative } : {}) };
  }
}

/** @typedef {{conn: Connection, mark: {by: Actor, value: unknown}}} Edit */
/** @param {Edit[]} edits @param {Connection} conn */
const other_edit = (edits, conn) => edits.find((e) => e.conn !== conn)?.mark;

const REQUESTS = new Set(['sub', 'unsub', 'method', 'flux', 'unflux']);
// What a source sends of its own on the source hop (source.md, A source that reads).
const READS = new Set(['sub', 'unsub', 'method']);
// Wire rule 17: on one connection, the messages of one class about one doc are served in the order
// sent. A method has no class: it waits for nothing and holds nothing back.
const ORDER_CLASS = Object.freeze({ sub: 'sub', unsub: 'sub', flux: 'flux', unflux: 'flux', viewed: 'presence', leaving: 'presence' });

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
  /** @type {Set<DocId>} */ released;
  /** @type {Set<DocId>} */ asked;
  /** @type {Set<DocId>} */ without_members;
  /** @type {Map<DocId, HubSource>} */ missing_pushes;
  /** @type {Map<RequestId, DocId>} */ open_subs;
  /** @type {number} */ serial;
  /** @type {Map<RequestId, ReturnType<typeof setInterval>>} */ working;
  /** @type {Map<string, Promise<unknown>>} */ turns;
  /** @type {Map<DocId, number>} */ viewing;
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
   * @param {ConnectOptions['send']} send
   * @param {ConnectOptions['on_close']} on_close
   * @param {ConnectOptions['drained']} drained
   * @param {ConnectOptions['buffered']} buffered
   */
  constructor(hub, actor, send, on_close, drained, buffered) {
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
    this.held = new Map(); // doc id → the {ver_base, ver_g} this connection was sent it at, kept after an unsub
    this.released = new Set(); // doc ids the tab unsubscribed and has not asked for again: never pushed
    this.asked = new Set(); // doc ids the tab sent `sub` for and has not unsubscribed since, served or not
    this.without_members = new Set(); // explicit subscriptions whose members the hub should leave to the reader
    this.missing_pushes = new Map(); // doc id → upstream owner asked for a push that has not arrived
    this.open_subs = new Map(); // id of a `sub` in `jobs` → the doc id it names
    this.serial = 0; // tells two connections of one actor apart in `Hub.demand`
    this.working = new Map(); // id received and not yet answered → the timer that says `working` for it (wire rule 18)
    this.turns = new Map(); // order class + doc id → the last message of that class still being served
    this.viewing = new Map(); // doc id → count of viewed without leaving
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
    const wire = JSON.parse(JSON.stringify(msg));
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
 * `reserved`, `run`, `flux`, `presence`, `release`, `unreserve` and
 * `commit_pending`, as `Source` has them. Four more are optional, and are how a
 * source in another process counts its readers (gad/hub-source.mjs):
 * `serves(kind, key)` claims a doc it does not hold yet, `load` is given the
 * connection as `client`, `want(kind, key, client)` says a connection is owed a
 * doc another doc names, and `unwant(kind, key, client)` that it stopped
 * reading one. `release(client)` ends everything of a closed connection, and
 * the optional `joined(client)` is told of each new one before its `welcome`.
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
  /** @type {[Connection, WireMessage, boolean][]} */ queue;
  /** @type {number} */ work;
  /** @type {Promise<void> | null} */ running;
  /** @type {((value?: void) => void) | null} */ idle;
  /** @type {boolean} */ pumping;
  /** @type {ReturnType<typeof setTimeout> | null} */ timer;
  /**
   * @type {{promise: Promise<{forced: {actor: Actor, jobs: RequestId[]}[]}>,
   *   resolve: (value: {forced: {actor: Actor, jobs: RequestId[]}[]}) => void,
   *   forced: {actor: Actor, jobs: RequestId[]}[], timer?: ReturnType<typeof setTimeout>} | null}
   */
  stopped;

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
    for (const s of sources) this.add(s);
    this.conns = new Set();
    this.fluxers = new Map(); // `${doc id}\n${field}` → standing edits, newest first
    this.queue = [];
    this.work = 0; // requests being served that take time: actions, and subs their source loads
    this.running = null; // while `work` is not 0, the promise that settles when the hub is idle again
    this.idle = null; // resolves `running`
    this.pumping = false;
    this.timer = null;
    this.stopped = null; // {promise, resolve, forced} once stop() ran
  }

  /** Whether `stop()` has run. */
  get stopping() { return this.stopped !== null; }

  /**
   * Attaches a source, also after the hub was made: a router that registers while the hub runs.
   * @param {HubSource} source
   * @returns {HubSource}
   */
  add(source) {
    if (!this.sources.includes(source)) this.sources.push(source);
    source.hubs.add(this);
    source.attach?.(this);
    return source;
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
   * has not sent `unsub`, else `null`: `subscribed` with no request is a push.
   * `push_pending` is a doc another names that its source has yet to send, and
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
    const conn = new Connection(this, actor, send, on_close, drained, buffered);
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
    if (msg.type === 'sub' && 'push_members' in msg && typeof msg.push_members !== 'boolean') {
      return this.close(conn, { code: 1008, why: 'push_members is a boolean' });
    }
    if (conn.reader && !READS.has(msg.type)) return this.close(conn, { code: 1008, why: `a source sends no ${msg.type}` });
    if (REQUESTS.has(msg.type)) {
      if (conn.working.has(msg.id)) return this.close(conn, { code: 1008, why: `id ${msg.id} is already open` });
      // Before the ack: a close that sending it brings on ends this job's timer with the others.
      this.#working(conn, msg.id);
      if (msg.type === 'sub') conn.open_subs.set(msg.id, id_of(msg.kind, msg.key));
      // Wire rule 9: a method is acked on receipt; its result follows.
      if (msg.type === 'method') conn.deliver({ type: 'ack', id: msg.id });
      if (conn.closed) return;
    } else if (msg.type !== 'viewed' && msg.type !== 'leaving') {
      return this.close(conn, { code: 1008, why: `the hub receives no ${msg.type}` });
    }
    this.queue.push([conn, msg, this.stopping && !conn.reader]);
    if (this.auto && !this.timer) this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 0);
  }

  // Wire rule 18: a job still open after `working_ms` says so, and again every `working_ms`, until
  // its answer or the close ends the timer. A page sees no ping, so this is what tells it a slow
  // request from a dead connection. The timer holds no process open.
  /** @param {Connection} conn @param {RequestId} id */
  #working(conn, id) {
    const timer = setInterval(() => conn.deliver({ type: 'working', id }), this.working_ms);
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
    const order = ORDER_CLASS[msg.type];
    const key = order && `${order} ${id_of(msg.kind, msg.key)}`;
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
    const list = msg.type === 'sub' && msg.push_members === false ? id_of(msg.kind, msg.key) : null;
    const new_mode = list !== null && !conn.without_members.has(list);
    const failed = (/** @type {unknown} */ e) => {
      // A sub its source answers `not_found` stands, and its setting with it (wire rules 6 and 8).
      const stands = /** @type {{class?: unknown} | null | undefined} */ (e)?.class === 'not_found' && conn.asked.has(list);
      if (new_mode && !stands) conn.without_members.delete(list);
      // A failed presence message has nothing to answer.
      if (msg.id !== undefined && conn.working.has(msg.id)) this.#refuse(conn, msg, error_of(e));
      else console.error('gad hub:', e);
    };
    try {
      if (late && msg.type !== 'unsub' && REQUESTS.has(msg.type)) {
        this.#refuse(conn, msg, { class: 'transient', why: 'offline' });
        return undefined;
      }
      // A concurrent push can deliver this very list while its source is loading it.
      if (new_mode) conn.without_members.add(list);
      const run = this.#handle(conn, msg, new_mode && conn.subs.has(list));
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
   * still had open, which the tabs send again (wire rule 14).
   * @param {{timeout?: number}} [options]
   * @returns {Promise<{forced: {actor: Actor, jobs: RequestId[]}[]}>}
   */
  stop({ timeout } = {}) {
    if (this.stopped) return this.stopped.promise;
    let resolve;
    /** @type {Promise<{forced: {actor: Actor, jobs: RequestId[]}[]}>} */
    const promise = new Promise((r) => { resolve = r; });
    this.stopped = { promise, resolve, forced: [] };
    for (const c of this.#tabs()) c.deliver({ type: 'offline' });
    this.#drain();
    if (timeout !== undefined && this.#tabs().length) {
      const t = setTimeout(() => {
        for (const c of this.#tabs()) {
          this.stopped.forced.push({ actor: c.actor, jobs: [...c.jobs] });
          this.close(c, { code: 1001, why: 'stop deadline' });
        }
      }, timeout);
      t.unref?.();
      this.stopped.timer = t;
    }
    this.#settled();
    return promise;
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
    // Its presence and flux end one delay after the close (`#left`): a tab that reconnects within it
    // says `viewed` and its standing flux again (gad/link.mjs), and no other tab sees a change.
    const fluxed = [...this.fluxers].filter(([, edits]) => edits.some((e) => e.conn === conn)).map(([f]) => f);
    if (conn.viewing.size || fluxed.length) setTimeout(() => this.#left(conn, fluxed), this.leaving_ms).unref?.();
    // The tentative docs it reserved and nobody added end with it.
    for (const s of this.sources) s.release(conn);
    this.conns.delete(conn);
    conn.on_close?.(how.code ?? (this.stopping ? 1001 : 1000), how.why ?? '');
    this.#settled();
  }

  // A transport's close may have no hub pass after it. Commit the end of presence and edits here.
  /** @param {Connection} conn @param {string[]} fluxed the keys of `fluxers` */
  #left(conn, fluxed) {
    /** @type {Set<HubSource>} */
    const sources = new Set();
    for (const [id, n] of conn.viewing) {
      const [kind, key] = split(id);
      const source = this.#source_of(kind, key);
      if (!source) continue;
      for (let i = 0; i < n; i++) source.presence(kind, key, conn.actor, false);
      sources.add(source);
    }
    for (const f of fluxed) {
      if (!this.fluxers.get(f)?.some((e) => e.conn === conn)) continue;
      const [id, field] = /** @type {[DocId, Field]} */ (f.split('\n'));
      const [kind, key] = split(id);
      const source = this.#source_of(kind, key);
      if (!source) continue;
      try { this.#edit(source, conn, kind, key, field, undefined)?.catch(() => {}); } catch { continue; } // a source that refuses to take it back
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

  // The source of a doc: the one that holds it, else the one that says it serves it, else the
  // first that owns its kind. Several sources may own one kind (source.md, Scope).
  /** @param {Kind} kind @param {Key} [key] @returns {HubSource | undefined} */
  #source_of(kind, key) {
    if (key !== undefined) {
      for (const s of this.sources) if (s.docs.has(id_of(kind, key))) return s;
      for (const s of this.sources) if (s.serves?.(kind, key)) return s;
    }
    return this.sources.find((s) => s.kinds.has(kind));
  }

  // Source rule 22 ("Each doc comes under its own owner's version"), its second sentence: a source
  // reads only docs of other owners, so its `sub` or `method` of a doc it serves itself is `denied`.
  /** @param {Connection} conn @param {HubSource | undefined} source @returns {WireError | null} */
  #own(conn, source) {
    return conn.reader && source === conn.reader ? { class: 'denied', why: 'a source reads only docs of other owners' } : null;
  }

  // The one answer to a job. A second answer is a hub bug and throws; a closed
  // connection's ids were accounted for as abandoned when it closed.
  /** @param {Connection} conn @param {WireMessage} msg the answer */
  #answer(conn, msg) {
    if (conn.closed) return;
    if (!conn.working.has(msg.id)) throw new Error(`id ${msg.id} answered twice or never asked`);
    conn.open_subs.delete(msg.id);
    this.#worked(conn, msg.id);
    conn.deliver(msg);
  }

  /** @param {Connection} conn @param {WireMessage} msg the request @param {WireError} error */
  #refuse(conn, msg, error) {
    this.#answer(conn, msg.type === 'sub' ? { type: 'nosub', id: msg.id, error } : { type: 'result', id: msg.id, error });
  }

  // Runs one message. Returns a promise only for a request that takes time: an action, and a `sub`
  // its source loads first.
  /**
   * @param {Connection} conn
   * @param {WireMessage} msg
   * @param {boolean} downgrade
   * @returns {Promise<void> | void}
   */
  #handle(conn, msg, downgrade) {
    const { kind, key } = msg;
    const id = id_of(kind, key);
    if (msg.type === 'viewed' || msg.type === 'leaving') {
      const on = msg.type === 'viewed';
      const n = conn.viewing.get(id) ?? 0;
      if (!on && !n) return;
      conn.viewing.set(id, n + (on ? 1 : -1));
      this.#source_of(kind, key)?.presence(kind, key, conn.actor, on);
      return;
    }
    const source = this.#source_of(kind, key);
    if (msg.type === 'sub') {
      const own = this.#own(conn, source);
      if (own) return this.#answer(conn, { type: 'nosub', id: msg.id, error: own });
      // `client` lets a source in another process count this connection among the doc's readers.
      const loading = source?.load?.({ kind, key, actor: conn.actor, version: msg.version ?? null, client: conn });
      if (typeof loading?.then !== 'function') return this.#sub(conn, msg, { downgrade });
      // Nothing is kept of the request while it loads: the doc is answered as it is when the load ends.
      return Promise.resolve(loading).then(
        () => { if (!conn.closed) return this.#sub(conn, msg, { downgrade, waited: true }); },
        // A refused load keeps nothing in `asked`, so the connection no longer reads the doc. `not_found`
        // is no refusal but the answer of a source without the doc: the request stands until its `unsub`.
        (e) => {
          if (e?.class === 'not_found' && !conn.closed) { conn.released.delete(id); conn.asked.add(id); }
          else if (!conn.asked.has(id) && !conn.subs.has(id)) source.unwant?.(kind, key, conn);
          throw e;
        },
      );
    }
    if (msg.type === 'unsub') {
      conn.subs.delete(id);
      conn.asked.delete(id);
      conn.without_members.delete(id);
      conn.released.add(id);
      conn.streams.delete(id);
      conn.missing_pushes.delete(id);
      source?.unwant?.(kind, key, conn);
      return this.#answer(conn, { type: 'ready', id: msg.id });
    }
    if (msg.type === 'flux' || msg.type === 'unflux') {
      const answer = (/** @type {WireError | undefined} */ error = undefined) => this.#answer(conn, { type: 'result', id: msg.id, ...(error ? { error } : {}) });
      try {
        if (!source) throw new Refusal('not_found', `no ${kind} ${key}`);
        const sent = this.#edit(source, conn, kind, key, msg.field, msg.type === 'flux' ? msg.value : undefined);
        if (sent) return sent.then(() => answer(), (e) => answer(error_of(e)));
        return answer();
      } catch (e) { return answer(error_of(e)); }
    }
    if (msg.type === 'method') {
      const own = this.#own(conn, source);
      if (own) return this.#answer(conn, { type: 'result', id: msg.id, error: own });
      if (!source) return this.#answer(conn, { type: 'result', id: msg.id, error: { class: 'not_found', why: `no ${kind} ${key}` } });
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
        (e) => this.#answer(conn, { type: 'result', id: msg.id, error: error_of(e) }),
      );
    }
    throw new Error(`the hub receives no ${msg.type}`);
  }

  /**
   * @param {Connection} conn
   * @param {WireMessage} msg a `sub`
   * @param {{downgrade: boolean, waited?: boolean}} how
   * @returns {Promise<void> | void}
   */
  #sub(conn, msg, { downgrade, waited = false }) {
    const { kind, key, version } = msg;
    const id = id_of(kind, key);
    const upgrade = msg.push_members !== false && conn.without_members.delete(id);
    conn.released.delete(id);
    // The tab's own request stands until its `unsub`, also when it is refused `not_found` here or
    // the doc goes `gone` later: `relay` pushes the doc when its owner makes it.
    conn.asked.add(id);
    const source = this.#source_of(kind, key);
    if (!source) return this.#answer(conn, { type: 'nosub', id: msg.id, error: { class: 'not_found', why: `no ${kind} ${key}` } });
    const d = source.docs.get(id);
    if (downgrade && conn.missing_pushes.size) {
      const before = conn.held.get(id);
      this.#drop_unneeded_pushes(conn);
      // A kept membership tx may now have answered this sub with its whole list.
      waited ||= conn.held.get(id) !== before;
    }
    if (!d) {
      const r = source.reserved.get(id);
      // The connection a tentative doc is reserved for is answered with it again.
      if (r?.client === conn) {
        this.tentative(source, r, { pushed: false });
        return this.#answer(conn, { type: 'ready', id: msg.id, version: { ver_base: source.ver_base, ver_g: source.ver_g } });
      }
      // A tentative doc lives on one connection: its actor's resume on another ends it, and is answered `gone`.
      if (r && version && r.actor === conn.actor) source.unreserve(kind, key);
      if (!version) return this.#answer(conn, { type: 'nosub', id: msg.id, error: { class: 'not_found', why: `no ${kind} ${key}` } });
      // A resume of a doc its source no longer has: gone, then ready, from the
      // source whose ver_base the resume names when several own the kind.
      const was = this.sources.find((s) => s.ver_base === version.ver_base && s.kinds.has(kind)) ?? source;
      if (was.ver_g < 1) was.ver_g = 1;
      conn.deliver({ type: 'tx', owner: was.owner, ver_base: was.ver_base, ver_g: was.ver_g, changes: [{ kind, key, gone: true }] });
      conn.subs.delete(id);
      conn.held.delete(id);
      conn.streams.delete(id);
      return this.#answer(conn, { type: 'ready', id: msg.id });
    }
    // Rule 19: the offset the tab holds says where the stream goes on for it, when it names this
    // stream and a place in it. Any other, and none, gets the stream from its start.
    const offset = msg.offset;
    if (d.stream && offset && offset.stream === d.stream.id && stream_holds(d.stream, offset.end)) {
      conn.streams.set(id, { stream: offset.stream, end: offset.end });
    } else conn.streams.delete(id);
    const unchanged = version && this.#unchanged(conn, source, d, version);
    // A sub that waited for its source, of a doc the connection was pushed whole meanwhile at the
    // version its source holds now, is answered without the doc again: that push is a `tx` on its
    // connection that carried the doc whole since the sub (rule 5).
    const h = conn.held.get(id);
    const pushed = waited && conn.subs.has(id) && !d.stream && h && h.ver_base === source.ver_base && h.ver_g === d.ver_g;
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
      }
      // An upgrade also asks for members when the list is unchanged. A push that answered
      // this sub with the list can still be waiting for its named docs on another open sub.
      if ((upgrade || (pushed && !unchanged)) && !conn.reader) {
        const seen = new Set([id]);
        const names = pushed && !unchanged ? this.#names(conn, id, d) : this.#members(d);
        for (const named of names) this.#gather_pushed(conn, named, groups, seen, waits);
      }
    } else this.#gather(conn, id, groups, 'sub', new Set(), waits);
    this.#send_groups(conn, groups);
    at ??= { ver_base: source.ver_base, ver_g: source.ver_g };
    // Rule 20: the answer follows the last part of the doc's stream, so the sub stays a job meanwhile.
    const parts = conn.parts.get(id);
    if (parts) waits.push(parts);
    // It names the version this answer sent the doc whole at.
    // A doc sent with no data names none: the answer confirms nothing the tab holds.
    const ready = { type: 'ready', id: msg.id, ...(d.data === undefined ? {} : { version: at }), ...(unchanged ? { unchanged: true } : {}) };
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
      if (!conn.closed) finish();
    })();
  }

  /**
   * Sends a tentative doc to the connection it is reserved for, whole and marked `tentative`, and
   * subscribes it: `pushed` unless the connection subscribes it already or it answers that connection's own `sub`. A connection of another
   * hub, a closed one, and one that unsubscribed the doc are sent nothing.
   * @param {HubSource} source
   * @param {Reservation} r
   * @param {{pushed?: boolean}} [options]
   */
  tentative(source, r, { pushed = true } = {}) {
    const conn = /** @type {Connection} */ (r.client);
    const id = id_of(r.kind, r.key);
    if (!this.conns.has(conn) || conn.closed || (pushed && conn.released.has(id))) return;
    if (source.ver_g < 1) source.ver_g = 1;
    const c = this.#with_fields(/** @type {TxChange} */ ({ kind: r.kind, key: r.key, data: r.data }), { fields: {} });
    c.tentative = true;
    // A doc the connection subscribes already is no push: a restarted owner sends it again as its own.
    if (pushed && !conn.subs.has(id)) c.pushed = true;
    const tx = { type: 'tx', owner: source.owner, ver_base: source.ver_base, ver_g: source.ver_g, changes: [c] };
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
    // Nor for a doc with no data: its source cannot read it, so it confirms nothing.
    if (d.data === undefined) return false;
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
      if (conn.closed || !conn.subs.has(id)) return null;
      const source = this.#source_of(kind, key);
      const stream = source?.docs.get(id)?.stream;
      const sent = conn.streams.get(id);
      return stream && sent && sent.stream === stream.id && sent.end !== stream_end(stream) ? { source, stream, from: sent.end } : null;
    };
    const run = (async () => {
      try {
        // In a promise's turn, so the entry below is set before anything here can end it.
        await null;
        do {
          await conn.drained_fn?.();
          const rest = left();
          if (!rest) return;
          const { source, stream, from } = rest;
          const tx = { type: 'tx', owner: source.owner, ver_base: source.ver_base, ver_g: source.ver_g,
            changes: [{ kind, key, append: stream_part(stream, from, this) }] };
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
  // when its owner makes it, as it does a doc the tab asked for itself.
  // `waits` collects the answers such a source still owes for what is gathered.
  /**
   * @param {Connection} conn
   * @param {DocId} id
   * @param {Map<HubSource, TxChange[]>} groups
   * @param {'sub' | 'pushed'} how
   * @param {Set<DocId>} seen
   * @param {Promise<unknown>[]} waits
   */
  #gather(conn, id, groups, how, seen, waits) {
    if (seen.has(id)) return;
    seen.add(id);
    const [kind, key] = split(id);
    const source = this.#source_of(kind, key);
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
    if (!d) return;
    // One its source cannot read goes with its fields and no body.
    /** @type {TxChange} */
    const c = { kind, key, ...(d.data === undefined ? {} : { data: d.data }) };
    if (d.members) c.members = d.members;
    this.#with_fields(c, d);
    this.#with_stream(conn, c, d);
    if (how === 'pushed') c.pushed = true;
    if (!groups.has(source)) groups.set(source, []);
    groups.get(source).push(c);
    // Source rule 23: nothing a doc names is pushed to a source that reads it.
    if (!conn.reader) for (const named of this.#names(conn, id, d)) this.#gather_pushed(conn, named, groups, seen, waits);
  }

  // A member or a pushed referent: gathered only when the connection neither
  // subscribes it nor released it, so no doc is sent twice or pushed back.
  /**
   * @param {Connection} conn
   * @param {DocId} id
   * @param {Map<HubSource, TxChange[]>} groups
   * @param {Set<DocId>} seen
   * @param {Promise<unknown>[]} waits
   */
  #gather_pushed(conn, id, groups, seen, waits) {
    if (!conn.subs.has(id) && !conn.released.has(id)) this.#gather(conn, id, groups, 'pushed', seen, waits);
  }

  // The ids of the referents of a doc's pushed relations.
  /** @param {DocRecord} d @returns {Generator<DocId>} */
  *#referents(d) {
    for (const [field, spec] of Object.entries(this.relations[d.kind] ?? {})) {
      if (spec.push === false) continue;
      const keys = d.data?.[field];
      if (keys === undefined || keys === null) continue;
      for (const k of /** @type {Key[]} */ (spec.many ? keys : [keys])) yield id_of(spec.kind, k);
    }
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

  // On a downgrade, a missing member can still be owed by another list, a pushed relation or
  // the tab's own sub (including one whose load is still open). Only release the others.
  /** @param {Connection} conn */
  #drop_unneeded_pushes(conn) {
    const named = this.#named(conn);
    for (const [id, source] of conn.missing_pushes) {
      if (named.has(id) || conn.asked.has(id) || conn.turns.has(`sub ${id}`)) continue;
      conn.missing_pushes.delete(id);
      const [kind, key] = split(id);
      source.unwant?.(kind, key, conn);
    }
    // An explicit read can still want the row, independently of this list's delivery.
    for (const source of this.sources) source.reconsider?.(conn);
  }

  // One tx per owner, in reverse discovery order: a pushed doc goes before the
  // doc that names it, and the subscribed or committing owner's tx last. An
  // owner met twice in a chain has one tx, so this order is not a promise.
  /** @param {Connection} conn @param {Map<HubSource, TxChange[]>} groups */
  #send_groups(conn, groups) {
    for (const [s, changes] of [...groups].reverse()) {
      if (!changes.length) continue;
      /** @type {TxMessage} */
      const tx = { type: 'tx', owner: s.owner, ver_base: s.ver_base, ver_g: s.ver_g, changes };
      this.#tell(conn, s);
      tx.changes = changes.map((c) => this.#others_flux(conn, c));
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
   * @param {Field} field
   * @param {unknown} value
   */
  #edit(source, conn, kind, key, field, value) {
    const id = id_of(kind, key);
    const f = `${id}\n${field}`;
    const before = this.fluxers.get(f) ?? [];
    const edits = before.filter((e) => e.conn !== conn);
    if (value !== undefined) {
      // A reconnect resends the standing edit before subscribing (rule 22).
      const old = edits.findIndex((e) => e.conn.closed && e.mark.by === conn.actor && same(e.mark.value, value));
      if (old >= 0) edits[old] = { conn, mark: edits[old].mark };
      else edits.unshift({ conn, mark: { by: conn.actor, value } });
    }
    const latest = edits[0];
    const previous = before[0];
    // The owner's mark outlives this hub's edits while another hub on the source holds one.
    const standing = latest ?? this.#edit_elsewhere(source, id, f);
    // Withdrawing an older edit leaves the owner's mark alone.
    const sent = standing && standing === previous ? undefined
      : source.flux(kind, key, field, standing?.mark.value, standing?.mark.by ?? conn.actor);
    // Filter the owner's tx before the result arrives.
    if (edits.length) this.fluxers.set(f, edits); else this.fluxers.delete(f);
    const accepted = () => {
      if (!latest || !previous || !same(previous.mark, latest.mark)) return;
      // The owner committed nothing. Only the old and new writers can see a difference.
      const writers = new Set([previous.conn, latest.conn]);
      const changed = [...writers].filter((c) => !same(other_edit(before, c), other_edit(edits, c)));
      if (changed.length) this.#send_flux(source, kind, key, changed);
    };
    if (sent) return sent.then(accepted, (error) => {
      // A refusal restores the prior writers, unless another request has replaced them.
      if (this.fluxers.get(f) === (edits.length ? edits : undefined)) {
        const standing = before.filter((e) => !e.conn.closed);
        if (standing.length) this.fluxers.set(f, standing); else this.fluxers.delete(f);
      }
      throw error;
    });
    if (!conn.closed) source.commit_pending(); // #left commits the closed tab’s fields together
    accepted();
  }

  // The newest edit of an open connection on another hub of `source`, as after an upgrade in one
  // process. A removed doc has none: its mark can only be taken back.
  /** @param {HubSource} source @param {DocId} id @param {string} f a key of `fluxers` @returns {Edit | undefined} */
  #edit_elsewhere(source, id, f) {
    if (!source.docs.has(id)) return undefined;
    for (const hub of source.hubs) {
      const edit = hub !== this && hub.fluxers.get(f)?.find((e) => !e.conn.closed);
      if (edit) return edit;
    }
    return undefined;
  }

  /** @param {HubSource} source @param {Kind} kind @param {Key} key @param {Connection[]} connections */
  #send_flux(source, kind, key, connections) {
    const d = source.docs.get(id_of(kind, key));
    if (!d) return;
    const changes = [{ kind, key, flux: d.fields.flux ?? null }];
    this.relay(source, { type: 'tx', owner: source.owner, ver_base: source.ver_base, ver_g: source.ver_g, changes }, connections);
  }

  /** @param {Connection} conn @param {TxChange} c @returns {TxChange} */
  #others_flux(conn, c) {
    if (!c.flux) return c;
    const id = id_of(c.kind, c.key);
    const flux = { ...c.flux };
    for (const field of Object.keys(flux)) {
      const edits = this.fluxers.get(`${id}\n${field}`);
      if (!edits || edits[0].conn !== conn) continue;
      const other = other_edit(edits, conn);
      if (other) flux[field] = other; else delete flux[field];
    }
    return { ...c, flux: Object.keys(flux).length ? flux : null };
  }

  /** @param {Connection} conn @param {TxMessage} tx */
  #sent(conn, tx) {
    for (const c of tx.changes) {
      const id = id_of(c.kind, c.key);
      if ('data' in c) {
        conn.missing_pushes.delete(id);
        if (!c.append) conn.streams.delete(id);
      }
      if (c.append) conn.streams.set(id, { stream: c.append.stream, end: c.append.end });
      if (c.pushed) conn.subs.add(id);
      if (c.gone) { conn.held.delete(id); conn.subs.delete(id); conn.streams.delete(id); } else conn.held.set(id, { ver_base: tx.ver_base, ver_g: tx.ver_g });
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
        if (d.members || 'members' in before || 'members' in ch) c.members = d.members;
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
   * A change's `append` is cut to one part for the connection, and the rest
   * follows in parts (wire rule 20). A doc the tx changes more than once goes
   * as one change (`#one_per_doc`).
   * @param {HubSource} source
   * @param {TxMessage} tx
   * @param {Connection[]} [connections]
   */
  relay(source, tx, connections = [...this.conns]) {
    tx = { ...tx, changes: this.#one_per_doc(source, tx.changes) };
    const by = new Map(tx.changes.filter((ch) => 'by' in ch).map((ch) => [id_of(ch.kind, ch.key), ch.by]));
    const out = [];
    for (const conn of connections) {
      if (conn.closed || conn.quiet) continue;
      // A connection waiting for an earlier tx receives later changes in that same delivery.
      if (source.defer?.(conn, tx)) continue;
      const waits = [];
      const changes = [];
      /** @type {Set<DocId>} */
      const seen = new Set();
      for (const ch of tx.changes) {
        const id = id_of(ch.kind, ch.key);
        if (!conn.subs.has(id)) continue;
        const c = { ...ch };
        // A patch goes out on the version the connection holds, else as the whole doc. A whole doc
        // is always enough: `patch` is an optimisation, to remove if it ever complicates things.
        const h = conn.held.get(id);
        const d = source.docs.get(id);
        if ('patch' in c && h && h.ver_base === tx.ver_base && h.ver_g >= c.base) c.base = h.ver_g;
        else if ('patch' in c) { delete c.patch; delete c.base; c.data = d.data; this.#with_fields(c, d); }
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
      let named = null; // what this connection's subscribed docs name, worked out when first needed
      for (const ch of tx.changes) {
        const id = id_of(ch.kind, ch.key);
        if (ch.gone || conn.subs.has(id) || conn.released.has(id)) continue;
        if (conn.asked.has(id) || (!conn.reader && (named ??= this.#named(conn)).has(id))) this.#gather(conn, id, groups, 'pushed', seen, waits);
      }
      for (const c of changes.slice(0, direct)) {
        if (c.gone || conn.reader) continue;
        const parent = id_of(c.kind, c.key);
        if (!conn.without_members.has(parent)) {
          for (const member of this.#members(c)) this.#gather_pushed(conn, member, groups, seen, waits);
        }
        const d = source.docs.get(parent);
        if (d) for (const id of this.#referents(d)) this.#gather_pushed(conn, id, groups, seen, waits);
      }
      // A doc this tx made or changed and a change here names keeps the tx's `by`.
      for (const c of changes.slice(direct)) if (by.has(id_of(c.kind, c.key))) c.by = by.get(id_of(c.kind, c.key));
      if (waits.length && source.defer?.(conn, tx, waits)) continue;
      out.push([conn, groups]);
    }
    for (const [conn, groups] of out) if (!conn.closed) this.#send_groups(conn, groups);
  }
}

/** @param {unknown} e @returns {WireError} */
function error_of(e) {
  if (e instanceof Refusal) return { class: e.class, why: e.why };
  return { class: 'internal', why: String(/** @type {{message?: unknown} | null | undefined} */ (e)?.message || e) };
}
