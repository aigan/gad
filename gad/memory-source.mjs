// `Source`, an in-memory owner of docs: it holds them, numbers its transactions, runs the kinds'
// actions and keeps presence and flux. A hub (gad/hub.mjs) reads it through the `HubSource`
// contract of gad/hub-common.mjs, and exports it.
//
// @tt-about memory-hub
import { merge_patch } from './wire.mjs';
import { deep_freeze } from './engine.mjs';
import { complete_change, DOC_FIELDS, field_of, fields_of, id_of, Refusal, same, stream_end, tx_of, whole_change } from './hub-common.mjs';

/** @typedef {import('./hub-common.mjs').Kind} Kind */
/** @typedef {import('./hub-common.mjs').Key} Key */
/** @typedef {import('./hub-common.mjs').DocId} DocId */
/** @typedef {import('./hub-common.mjs').Actor} Actor */
/** @typedef {import('./hub-common.mjs').ActionName} ActionName */
/** @typedef {import('./hub-common.mjs').Field} Field */
/** @typedef {import('./hub-common.mjs').Version} Version */
/** @typedef {import('./hub-common.mjs').OwnerVersion} OwnerVersion */
/** @typedef {import('./hub-common.mjs').Ref} Ref */
/** @typedef {import('./hub-common.mjs').DocData} DocData */
/** @typedef {import('./hub-common.mjs').Patch} Patch */
/** @typedef {import('./hub-common.mjs').ActionParams} ActionParams */
/** @typedef {import('./hub-common.mjs').DocFields} DocFields */
/** @typedef {import('./hub-common.mjs').StreamInit} StreamInit */
/** @typedef {import('./hub-common.mjs').Stream} Stream */
/** @typedef {import('./hub-common.mjs').DocRecord} DocRecord */
/** @typedef {import('./hub-common.mjs').Change} Change */
/** @typedef {import('./hub-common.mjs').TxChange} TxChange */
/** @typedef {import('./hub-common.mjs').TxMessage} TxMessage */
/** @typedef {import('./hub-common.mjs').Reservation} Reservation */
/** @typedef {import('./hub-common.mjs').TentativeDoc} TentativeDoc */
/** @typedef {import('./hub-common.mjs').RunAnswer} RunAnswer */
/** @typedef {import('./hub-common.mjs').Load} Load */
/** @typedef {import('./hub-common.mjs').Connection} Connection */
/** @typedef {import('./hub.mjs').Hub} Hub */

/** @typedef {DocRecord & {members: Ref[] | null, data_g: number}} MemoryRecord A doc as `Source` holds it. `data_g`: the `ver_g` of its last change other than its flux and viewers. */
/** @typedef {Ref & {data: DocData | undefined, members: Ref[] | null, appended?: unknown[]}} WorkDoc A doc as a transaction has it. */
/**
 * @typedef {Ref & {created?: {data: DocData, members: null, held: boolean}, patches: Patch[], members?: Ref[],
 *   appended?: unknown[], removed?: boolean}} WorkEntry What a transaction changes of one doc. `held`: the source
 *   held the doc when `create` was called, one this transaction had removed.
 */
/** @typedef {Readonly<Ref & {data: DocData | undefined, members: Ref[] | null, version: Readonly<Version>}>} DocView */
/** @typedef {(this: DocView, params: ActionParams, tx: Tx) => unknown} Action */
/** @typedef {(asked: {actor: Actor, kind: Kind, key: Key, name: ActionName, params: ActionParams, doc: DocView}) => unknown} Handler */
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

// What a change may carry and still leave every version of its doc current (wire rule 11).
const PRESENCE_ONLY = new Set(['kind', 'key', 'flux', 'viewers', 'deriving', 'by']);

// A deep-frozen copy, so a source never shares state with its caller. Throws for a value JSON cannot write: a
// source holds only what a hub can send, so a commit is never refused once it is applied.
const freeze = (value) => {
  const copy = structuredClone(value);
  JSON.stringify(copy);
  return deep_freeze(copy);
};

// An action's result as the wire carries it (JSON). Throws for one JSON cannot write.
const as_result = (/** @type {unknown} */ value) => {
  const json = JSON.stringify(value);
  return json === undefined ? undefined : JSON.parse(json);
};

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

// The wire `append` of a stream's items from index `from`; its `at` is the offset the first of them starts at.
/** @param {Stream} st @param {number} [from] */
function append_of(st, from = 0) {
  const at = from === 0 ? st.at : st.items[from - 1].end;
  return { stream: st.id, at, end: stream_end(st), items: st.items.slice(from).map((x) => x.item) };
}

// A record as a source holds a doc: its data is as new as the record.
/**
 * @param {{kind: Kind, key: Key, data: DocData | undefined, members?: Ref[] | null, fields?: DocFields,
 *   ver_g: number, stream?: Stream | null}} doc
 * @returns {MemoryRecord}
 */
function new_record({ kind, key, data, members = null, fields = {}, ver_g, stream = null }) {
  return { kind, key, data, members, fields, ver_g, data_g: ver_g, stream };
}

// What an action changes: created, set, re-membered and removed docs, collected
// and committed as one transaction only once the action returns.
export class Tx {
  /** @type {Source} */ #source;
  /** @type {Actor} */ #actor;
  /** @type {Map<DocId, WorkEntry>} */ #work = new Map();
  /** @type {TentativeDoc[]} */ #tentative = [];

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
    const data = /** @type {DocData | undefined} */ ((w?.patches ?? []).reduce((held, patch) => merge_patch({ target: held, patch }), d.data));
    /** @type {WorkDoc} */
    const doc = { kind: ref.kind, key: ref.key, data, members: w?.members ?? d.members };
    if (w?.appended) doc.appended = w.appended;
    return doc;
  }

  // The source's next key that this transaction is not already creating a doc under.
  /** @param {Kind} kind @returns {Key} */
  #new_key(kind) {
    let key;
    do key = this.#source.new_key(kind);
    while (this.#work.has(id_of(kind, key)));
    return key;
  }

  /**
   * A new doc of `kind` with `data`; the key is the source's next free one unless given. Returns `{kind, key}`.
   * @param {Kind} kind
   * @param {DocData} data
   * @param {Key} [key]
   * @returns {Ref}
   */
  create(kind, data, key = this.#new_key(kind)) {
    if (this.get({ kind, key })) throw new Refusal('denied', `${kind} ${key} exists`);
    this.#refuse_reserved(kind, key);
    const held = this.#source.docs.has(id_of(kind, key));
    this.#work.set(id_of(kind, key), { kind, key, created: { data: freeze(data), members: null, held }, patches: [] });
    // A doc this transaction itself reserved is stored instead.
    this.#tentative = this.#tentative.filter((t) => t.kind !== kind || t.key !== key);
    return { kind, key };
  }

  // Only the actor a key is reserved for may create a doc under it, and only in the source that reserved it.
  /** @param {Kind} kind @param {Key} key */
  #refuse_reserved(kind, key) {
    const id = id_of(kind, key);
    const reserved = this.#source.reserved.get(id);
    if ((reserved && reserved.actor !== this.#actor) || this.#source.reserved_beside(id)) throw new Refusal('denied', `${kind} ${key} is reserved`);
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
    const ref = { kind, key: this.#new_key(kind) };
    this.#tentative.push({ ...ref, data: freeze(data) });
    return ref;
  }

  /** The docs this transaction reserved and did not create, `[{kind, key, data}]`. */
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
    w.appended = [...(w.appended ?? []), ...items.map(freeze)];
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

  // The wire changes this transaction makes, each attributed to `by`. Refuses the whole transaction
  // when what other runs did while it waited leaves a key it creates or reserves no longer its own.
  /** @param {Actor} by @returns {Change[]} */
  changes(by) {
    /** @type {Change[]} */
    const out = [];
    // Another run stored a doc under the key: a tentative doc is never among `docs`, here or in a source beside this one.
    for (const { kind, key } of this.#tentative) {
      const id = id_of(kind, key);
      if (this.#source.docs.has(id) || this.#source.taken_beside(id)) throw new Refusal('denied', `${kind} ${key} exists`);
    }
    for (const [id, w] of this.#work) {
      const d = this.#source.docs.get(id);
      if (w.removed) { if (d) out.push({ kind: w.kind, key: w.key, gone: true, by }); continue; }
      // Another run made it while this one waited: `create` refuses a doc that exists.
      if (w.created && !w.created.held && d) throw new Refusal('denied', `${w.kind} ${w.key} exists`);
      // Another run reserved the key meanwhile, which `create` refuses too.
      if (w.created) this.#refuse_reserved(w.kind, w.key);
      // A doc removed while the action ran is not made anew.
      const now = d || w.created ? this.get(w) : undefined;
      if (!now) throw new Refusal('not_found', `no ${w.kind} ${w.key}`);
      // A patch over no data would be committed as the whole doc, and `#apply` takes no append to it.
      if (!w.created && (w.patches.length || w.appended?.length) && d.data === undefined) throw new Refusal('transient', d.fields.not_live?.why || 'not read');
      if (d && w.created) {
        // Removed and created anew: a new doc, which keeps no field, member or stream of the one it replaces.
        out.push({ kind: w.kind, key: w.key, gone: true, by }, { kind: w.kind, key: w.key, data: now.data,
          ...(now.members || d.members ? { members: now.members ?? [] } : {}), ...(w.appended?.length ? { append: w.appended } : {}), by });
        continue;
      }
      /** @type {Change} */
      const c = { kind: w.kind, key: w.key };
      if (!d || !same(d.data, now.data)) c.data = now.data;
      if (now.members !== (d?.members ?? null) && !same(now.members, d?.members ?? null)) c.members = now.members;
      if (w.appended?.length) c.append = w.appended;
      // A doc is deriving while its last change said so, so this one repeats it. The mark alone is no change.
      if (Object.keys(c).length > 2) out.push({ ...c, ...(d?.deriving === true ? { deriving: true } : {}), by });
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

/**
 * An in-memory owner. `ver_g` is the number of its last transaction: 0 by default, and at least 1
 * when it starts with docs. `docs` are `{kind, key, data, members?, stream?, ver_g?, …fields}`,
 * a doc's `ver_g` being between 1 and the source's, which it is when not given, and `stream` being `{id, at?, items}`: an append stream (wire rule 19), whose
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
 * any other class it does not. A resume whose load ends `not_found` is answered `gone` and `ready`, and the
 * client a tentative doc is reserved for is answered with that doc. Returning anything but a promise waits for nothing.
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
  /** @type {Map<DocId, MemoryRecord>} */ docs;
  /** @type {Set<Hub>} */ hubs;
  /** @type {number} */ keys;
  /** @type {Map<DocId, Map<Actor, number>>} */ viewing;
  /** @type {Map<DocId, NonNullable<DocFields['flux']>>} */ fluxes;
  /** @type {Set<DocId>} */ pending;
  /** @type {Map<DocId, Reservation>} */ reserved;
  /** @type {Map<string, {run: Promise<RunAnswer>, client?: Connection}>} */ running;
  /** @type {Map<string, Promise<RunAnswer>>} */ done;

  /** @param {SourceOptions} options */
  constructor({ owner, ver_base, ver_g = 0, kinds = [], docs = [], actions = {}, authorize, load, measure = () => 1 }) {
    if (typeof owner !== 'string' || typeof ver_base !== 'string') throw new TypeError('a source needs an owner and a ver_base');
    if (authorize !== undefined && (authorize === null || typeof authorize !== 'object')) throw new TypeError('authorize is the handlers by kind: {kind: handler}');
    this.owner = owner;
    this.ver_base = ver_base;
    // A tx carries a ver_g of 1 or more (wire.md), so a source that starts with docs starts there.
    this.ver_g = docs.length ? Math.max(ver_g, 1) : ver_g;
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
    this.running = new Map(); // actor + req → the run in progress (wire rule 16)
    this.done = new Map(); // actor + req → the answer of a run that ended, kept as long as the source (wire rule 16)
    for (const d of docs) {
      const fields = Object.fromEntries(DOC_FIELDS.filter((f) => f in d).map((f) => [f, freeze(d[f])]));
      this.docs.set(id_of(d.kind, d.key), new_record({ kind: d.kind, key: d.key, data: freeze(d.data), members: freeze(d.members ?? null),
        fields, ver_g: d.ver_g ?? this.ver_g, stream: d.stream ? new_stream(d.stream, measure) : null }));
      if (fields.flux) this.fluxes.set(id_of(d.kind, d.key), fields.flux);
      this.kinds.add(d.kind);
    }
  }

  // The other sources on this source's hubs. They can own the same kinds, and a hub serves one doc under a kind and key.
  #beside() { return [...this.hubs].flatMap((hub) => hub.sources).filter((s) => s !== this); }

  /** Whether another source on a hub of this one reserved the doc as tentative. @param {DocId} id */
  reserved_beside(id) { return this.#beside().some((s) => s.reserved.has(id)); }

  /** Whether another source on a hub of this one holds the doc or reserved it. @param {DocId} id */
  taken_beside(id) { return this.#beside().some((s) => s.docs.has(id) || s.reserved.has(id)); }

  /** The next generated key for `kind` that no doc holds and none is reserved under, here or beside. @param {Kind} kind @returns {Key} */
  new_key(kind) {
    /** @type {Key} */
    let key;
    /** @type {DocId} */
    let id;
    do {
      key = /** @type {Key} */ (`${kind}-${++this.keys}`);
      id = id_of(kind, key);
    } while (this.docs.has(id) || this.reserved.has(id) || this.taken_beside(id));
    return key;
  }

  /** The doc's frozen view: `{kind, key, data, members, version}`. @param {Kind} kind @param {Key} key @returns {DocView | undefined} */
  view(kind, key) {
    const d = this.docs.get(id_of(kind, key));
    return d && Object.freeze({ kind, key, data: d.data, members: d.members, version: Object.freeze({ ver_base: this.ver_base, ver_g: d.ver_g }) });
  }

  /**
   * The version to send what is no commit of this source at: `ver_g` is at least 1 from then on.
   * @returns {Version}
   */
  sendable_version() {
    if (this.ver_g < 1) this.ver_g = 1;
    return { ver_base: this.ver_base, ver_g: this.ver_g };
  }

  /**
   * Commits one transaction of wire-form changes (`data`, `patch` or `gone`, and
   * the fields), with any pending presence and flux, and publishes it to every
   * attached hub. A field given as `null` or `undefined` is cleared, and one not named keeps
   * its value. A change's `append: [item, …]` adds items to the doc's
   * stream, and `stream: {id, at?, items}` starts its stream over under a new
   * id, as a truncated or rotated log does; neither goes with a `patch`, nor with the other: what the
   * new stream starts with is in its `items`. Returns its `{owner, ver_base, ver_g}`, or null when there was
   * nothing to commit. A change that makes a doc under a reserved key cannot apply, whichever source on its
   * hubs reserved it: only an action of that source creates a tentative doc. A batch with a change that cannot apply throws and commits nothing: the docs,
   * `ver_g` and the pending presence and flux stay as they were, and no hub is sent a `tx`. Content JSON cannot
   * write cannot apply.
   * @param {Change[]} [changes]
   * @param {{ver_g?: number}} [opts]
   * @returns {OwnerVersion | null}
   */
  commit(changes = [], { ver_g } = {}) { return this.#commit(changes, ver_g); }

  // `commit`, where `reserve` says the batch is an action's, which alone may make a doc under a key reserved here.
  // It stores what the action reserved, before a hub hears of the batch: a send can bring on another commit.
  /** @param {Change[]} changes @param {number | undefined} ver_g @param {() => void} [reserve] @returns {OwnerVersion | null} */
  #commit(changes, ver_g, reserve) {
    changes = this.#with_pending(changes);
    if (!changes.length) { this.pending.clear(); return null; }
    const g = ver_g ?? this.ver_g + 1;
    if (!(g > this.ver_g)) throw new RangeError(`${this.owner} commits ver_g ${g} after ${this.ver_g}`);
    // Each doc the batch touches is changed in a copy, and `undo` keeps the record it replaced and
    // its stream's length, so a change that throws puts every doc back as it was.
    /** @type {Map<DocId, {rec?: MemoryRecord, len?: number}>} */
    const undo = new Map();
    /** @type {{kind: Kind, id: DocId}[]} */
    const created = [];
    let out;
    try {
      out = changes.map((ch) => this.#apply(ch, g, undo, created));
      const held = created.find(({ id }) => (!reserve && this.reserved.has(id)) || this.reserved_beside(id));
      if (held) throw new Error(`${this.owner} makes ${held.id}, which is reserved for a tentative doc`);
    } catch (e) {
      for (const [id, { rec, len }] of undo) {
        if (rec) this.docs.set(id, rec); else this.docs.delete(id);
        if (rec?.stream) rec.stream.items.length = len;
      }
      throw e;
    }
    this.ver_g = g;
    this.pending.clear();
    // What `flux` merges into follows what was committed: a removed doc keeps no mark.
    for (const c of out) {
      if (c.flux) this.fluxes.set(id_of(c.kind, c.key), c.flux);
      else if (c.gone || 'flux' in c) this.fluxes.delete(id_of(c.kind, c.key));
    }
    for (const { kind, id } of created) {
      this.kinds.add(kind);
      // A tentative doc that is created is stored: its reservation ends, under the same key.
      this.reserved.delete(id);
    }
    reserve?.();
    const version = { owner: this.owner, ver_base: this.ver_base, ver_g: g };
    this.#relay(tx_of(version, out));
    return version;
  }

  // No hub writes before all have fitted the tx: a write can bring on a commit, whose tx would pass this one on the
  // hubs left, and whose `ver_g` they would send this one at.
  /** @param {TxMessage} tx */
  #relay(tx) {
    const hubs = [...this.hubs];
    const relay_all = () => { for (const hub of hubs) hub.relay(this, tx); };
    hubs.reduce((send, hub) => () => hub.hold_writes(send), relay_all)();
  }

  /**
   * @param {Change} ch
   * @param {number} g
   * @param {Map<DocId, {rec?: MemoryRecord, len?: number}>} undo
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
      if ('append' in ch && 'stream' in ch) throw new Error(`${this.owner} appends to ${id} beside a new stream`);
      if (!('data' in ch) && d?.data === undefined && ('patch' in ch || 'append' in ch || 'stream' in ch)) throw new Error(`${this.owner} changes ${id}, which has no data, by patch or stream`);
      if (!d) {
        if (!('data' in ch) && !ch.not_live) throw new Error(`${this.owner} changes ${id}, which it does not have, without data or not_live`);
        d = new_record({ kind: ch.kind, key: ch.key, data: undefined, ver_g: g });
        created.push({ kind: ch.kind, id });
      } else if (d === undo.get(id).rec) d = { ...d, fields: { ...d.fields } };
      this.docs.set(id, d);
      const unread = d.data === undefined && !!undo.get(id).rec; // made earlier without data
      if ('data' in ch) c.data = d.data = freeze(ch.data);
      else if ('patch' in ch) {
        c.patch = freeze(ch.patch);
        c.base = d.ver_g;
        d.data = merge_patch({ target: d.data, patch: c.patch });
      }
      if ('stream' in ch) {
        // The stream starts over: the doc goes out whole, since no tab's offset holds in the new one.
        d.stream = new_stream(ch.stream, this.measure);
        c.data = d.data;
        c.append = append_of(d.stream);
      } else if ('append' in ch) {
        if (!d.stream) throw new Error(`${this.owner} appends to ${id}, which has no stream`);
        const from = d.stream.items.length;
        stream_add(d.stream, ch.append, this.measure);
        c.append = append_of(d.stream, from);
      }
      // A member without a kind or key throws here, where the batch is still taken back, and not in a hub's relay.
      for (const m of ch.members ?? []) id_of(m.kind, m.key);
      // A list cleared with `null` is `[]` (wire.md, `members`); a doc with no list takes none.
      if ('members' in ch && (ch.members || d.members)) c.members = d.members = freeze(ch.members ?? []);
      // JSON leaves out an `undefined` field, and a tab keeps one that no change carries: `null` clears it there too.
      for (const f of DOC_FIELDS) if (f in ch) c[f] = d.fields[f] = freeze(ch[f] ?? null);
      // Deriving is no kept field: the doc is deriving while its last change said so.
      d.deriving = ch.deriving === true;
      // The first data of a doc made without any goes whole: a reader told only its `not_live` holds no field and no list.
      if (unread && 'data' in ch) complete_change(c, { doc: d, fields: fields_of(d) });
      else if (d.deriving) c.deriving = true;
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
   * @param {{value: unknown, actor: Actor}} edit
   */
  flux(kind, key, field, { value, actor }) {
    const id = id_of(kind, key);
    if (field === undefined) throw new TypeError(`${id}: flux needs a field`);
    if (value !== undefined && !this.docs.has(id)) throw new Refusal('not_found', `no ${kind} ${key}`);
    const map = { ...(this.fluxes.get(id) ?? {}) };
    if (value === undefined) delete map[field]; else map[field] = { by: actor, value };
    // Copied now: a value JSON cannot write is refused here, not by the commit it would ride on.
    if (Object.keys(map).length) this.fluxes.set(id, freeze(map)); else this.fluxes.delete(id);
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
    const all = [...this.docs.values()].map((d) => ({ ...whole_change(d),
      ...(this.pending.has(id_of(d.kind, d.key)) ? this.#present(id_of(d.kind, d.key)) : {}) }));
    const version = this.commit(all);
    for (const r of this.reserved.values()) for (const hub of this.hubs) hub.tentative(this, r);
    return version;
  }

  // The source owns the kind from then on, as of a doc it stores: a hub finds a tentative doc's source by it.
  /** @param {TentativeDoc[]} list @param {Actor} actor @param {Connection} [client] */
  #reserve(list, actor, client) {
    for (const t of list) {
      this.kinds.add(t.kind);
      this.reserved.set(id_of(t.kind, t.key), { ...t, actor, client });
    }
  }

  /**
   * Ends every reservation of `client`, as when its connection closes: nobody added those docs. It takes a `ver_g`
   * and publishes nothing: a `gone` that later answers a resume of a tentative doc is then above the version it was
   * sent at, so a tab applies it (rule 2).
   * @param {Connection} client
   */
  end_reservations(client) {
    let any = false;
    for (const [id, r] of this.reserved) if (r.client === client) { this.reserved.delete(id); any = true; }
    if (any) this.ver_g++;
  }

  /** Ends everything of a closed connection. @param {Connection} client */
  release(client) { this.end_reservations(client); }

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
   * (`tx.tentative`) are for: a hub gives its connection, which the source only compares. The
   * answer lists them as `tentative: [{kind, key, data}]` when it reserved any. A run that reserved
   * and changed nothing keeps no `req` either: sent again, it reserves anew. `result` is what the
   * action returned as JSON carries it, and an action whose result JSON cannot write fails and commits nothing.
   * @param {ActionName} name
   * @param {Kind} kind
   * @param {Key} key
   * @param {ActionParams} [params]
   * @param {{actor: Actor, version?: Version | null, req?: string, client?: Connection}} opts
   * @returns {Promise<RunAnswer>}
   */
  run(name, kind, key, params = {}, { actor, version = null, req, client }) {
    if (req === undefined || params.dry_run === true) return this.#run(name, kind, key, params, { actor, version, client });
    const k = `${actor}\n${req}`;
    const done = this.done.get(k);
    if (done) return done;
    // A run that only reserved keeps no record: sent again, it reserves anew. What it reserves is for its own client, so
    // a repeat for another client that joined it runs again once it ends.
    const only_reserved = (/** @type {RunAnswer} */ answer) => Boolean(answer.tentative) && !answer.versions.length;
    const joined = this.running.get(k);
    if (joined) {
      if (joined.client === client) return joined.run;
      return joined.run.then((answer) => (only_reserved(answer) ? this.run(name, kind, key, params, { actor, version, req, client }) : answer));
    }
    const run = this.#run(name, kind, key, params, { actor, version, client });
    this.running.set(k, { run, client });
    // Attached before any repeat's `then`, so a repeat that runs again no longer finds this run.
    run.then((answer) => {
      this.running.delete(k);
      if (!only_reserved(answer)) this.done.set(k, run);
    }, () => this.running.delete(k));
    return run;
  }

  /**
   * @param {ActionName} name
   * @param {Kind} kind
   * @param {Key} key
   * @param {ActionParams} params
   * @param {{actor: Actor, version: Version | null, client?: Connection}} options
   * @returns {Promise<RunAnswer>}
   */
  async #run(name, kind, key, params, { actor, version, client }) {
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
    // Before anything is committed or reserved: a result no answer can carry refuses the action.
    const result = as_result(typeof out?.then === 'function' ? await out : out);
    const changes = params.dry_run === true ? [] : tx.changes(actor);
    // Reserved only now: a dry run, a refusal and a failure reserve nothing.
    const tentative = params.dry_run === true ? [] : tx.reservations();
    const reserve = () => this.#reserve(tentative, actor, client);
    const version_out = changes.length ? this.#commit(changes, undefined, reserve) : null;
    // With no change to ride on, reserving takes a `ver_g` of its own and publishes nothing.
    if (!changes.length && tentative.length) { reserve(); this.ver_g++; }
    return { result, versions: version_out ? [version_out] : [], ...(tentative.length ? { tentative } : {}) };
  }
}
