// What the hub (gad/hub.mjs), the in-memory source (gad/memory-source.mjs) and the remote one
// (gad/hub-source.mjs) use. It imports none of them, so they form no cycle. An app imports `Refusal`
// and `DOC_FIELDS` from gad/hub.mjs.
//
// @tt-about memory-hub
import { DOC_FIELDS, parse_wire_id, wire_id } from './wire.mjs';

export { DOC_FIELDS };

/** @typedef {import('./hub.mjs').Hub} Hub */
/** @typedef {ReturnType<Hub['connect']>} Connection */
// The brands keep apart texts that stand beside each other in signatures; on the wire all are strings.
/** @typedef {string & {readonly __brand: 'kind'}} Kind A kind's name. */
/** @typedef {string & {readonly __brand: 'key'}} Key A doc's key among those of its kind. */
/** @typedef {string & {readonly __brand: 'doc_id'}} DocId `kind/key`. */
/** @typedef {string & {readonly __brand: 'actor'}} Actor Who a connection or an action is for. */
/** @typedef {string & {readonly __brand: 'field'}} Field A field of a doc that a flux marks. */
/** @typedef {string & {readonly __brand: 'action'}} ActionName */
/** @typedef {number} RequestId */
/** @typedef {import('./doc.mjs').ErrorClass} ErrorClass */
/** @typedef {{class: ErrorClass, why: string}} WireError */
/** @typedef {import('./doc.mjs').Version} Version */
/** @typedef {Version & {owner: string}} OwnerVersion */
/** @typedef {{kind: Kind, key: Key}} Ref */
/** @typedef {Record<string, unknown>} DocData */
/** @typedef {Record<string, unknown>} Patch A JSON merge patch (RFC 7396). */
/** @typedef {Record<string, unknown> & {dry_run?: boolean}} ActionParams */
/**
 * @typedef {object} DocFields
 * @property {Record<Field, {by: Actor, value: unknown}> | null} [flux]
 * @property {Actor[] | null} [viewers]
 * @property {{why?: string} | null} [lock]
 * @property {{why?: string} | null} [not_live]
 */
/** @typedef {{id: string, at?: number, items?: unknown[]}} StreamInit */
/** @typedef {{id: string, at: number, items: {item: unknown, end: number}[]}} Stream Each item with the offset after it. */
/** @typedef {import('./doc.mjs').Append & {more?: true}} StreamPart */
/**
 * @typedef {Ref & {data: DocData | undefined, members: Ref[] | null | undefined, fields: DocFields, ver_g: number,
 *   stream: Stream | null, deriving?: boolean, unread?: boolean}} DocRecord A doc as its source holds it. `members` is
 *   `null` for a doc with no list in this process; from another process, undefined for one its source never named members
 *   of. `unread` is set by a source in another process that could not read the doc it holds.
 */
/**
 * @typedef {Ref & DocFields & {data?: DocData, patch?: Patch, base?: number, members?: Ref[] | null,
 *   append?: unknown[], stream?: StreamInit, gone?: boolean, by?: Actor, deriving?: boolean,
 *   tentative?: boolean, pushed?: boolean}} Change One doc's change, as a source commits it.
 */
/**
 * @typedef {Omit<Change, 'append' | 'members' | 'stream'> & {members?: Ref[], append?: StreamPart, stream?: never}} TxChange
 *   A change as a `tx` carries it: a cleared list is `[]`, and stream items, a new stream's too, are a part in `append`.
 */
/**
 * @template [C=TxChange]
 * @typedef {OwnerVersion & {type: 'tx', changes: C[]}} TxMessage
 */
/**
 * @typedef {Record<string, unknown> & {type: string, id?: RequestId, kind?: Kind, key?: Key, version?: Version | null,
 *   push_members?: boolean, offset?: {stream: string, end: number}, field?: Field, value?: unknown, name?: ActionName,
 *   params?: ActionParams, req?: string, error?: WireError}} WireMessage
 */
/** @typedef {Ref & {data: DocData}} TentativeDoc A doc an action reserves, before it is recorded for whom. */
/** @typedef {TentativeDoc & {actor?: Actor, client?: Connection}} Reservation */
/** @typedef {{result: unknown, versions: OwnerVersion[], tentative?: TentativeDoc[]}} RunAnswer */
/** @typedef {(asked: Ref & {actor: Actor, version: Version | null, client: Connection}) => unknown} Load */
/** @typedef {Promise<void>[]} PushBatch The tails of the request chains for one gathering of pushes. */
/**
 * @typedef {object} HubSource What a hub needs of a source: `Source`, or `RemoteSource`. What is optional is how a source in
 *   another process counts the readers of its docs (gad/hub-source.mjs).
 * @property {string | null} owner null until the first `welcome` of a source in another process. It holds no doc and has
 *   answered no `sub` before that, so the hub sends nothing in its name
 * @property {string | null} ver_base null until the first `welcome` sets `owner`
 * @property {number} ver_g
 * @property {Set<Kind>} kinds
 * @property {Map<DocId, DocRecord>} docs
 * @property {Set<Hub>} hubs
 * @property {Map<DocId, Reservation>} reserved
 * @property {{why: string} | null} unreachable
 * @property {(name: ActionName, kind: Kind, key: Key, params: ActionParams | undefined,
 *   opts: {actor: Actor, version?: Version | null, req?: string, client?: Connection}) => Promise<RunAnswer>} run
 * @property {(kind: Kind, key: Key, field: Field, mark: {value: unknown, actor: Actor}) => (void | Promise<unknown>)} flux
 * @property {(kind: Kind, key: Key, actor: Actor, on: boolean) => void} presence
 * @property {(client: Connection) => void} release ends everything of a closed connection
 * @property {(client: Connection) => void} [end_reservations] ends a closed connection's tentative docs, and publishes nothing
 * @property {(id: DocId) => boolean} [stale] whether the doc held may be older than the version it would be sent at
 * @property {(kind: Kind, key: Key) => void} unreserve
 * @property {() => Version | null} sendable_version a version to send in the owner's name, its `ver_g` at least 1,
 *   or null when a remote owner has not supplied one yet
 * @property {() => unknown} commit_pending
 * @property {(hub: Hub) => void} [attach]
 * @property {(kind: Kind, key: Key) => boolean} [serves] claims a doc it does not hold yet
 * @property {Load} [load] makes a `sub` wait for the promise it returns
 * @property {(kind: Kind, key: Key, client: Connection, pushes?: PushBatch) => Promise<unknown> | undefined} [want] counts a connection as a reader
 *   when another doc names this one, the tab asked for it before the source joined, or the hub sends it from this source
 * @property {(kind: Kind, key: Key, client: Connection) => void} [unwant] says a connection stopped reading a doc. Every
 *   source is told, also one that does not count the connection: it does nothing then
 * @property {(client: Connection) => void} [joined] is told of each new connection before its `welcome`
 * @property {(kind: Kind, key: Key, client: Connection) => boolean} [wanted_by] whether it counts a connection among a doc's readers
 * @property {(client: Connection, tx: TxMessage, waits?: Promise<unknown>[]) => boolean} [defer]
 * @property {(client: Connection) => void} [reconsider]
 */

/** A doc's field as it stands, `null` when unset. @param {Pick<DocRecord, 'fields'> | undefined} d @param {keyof DocFields} f */
export const field_of = (d, f) => d?.fields[f] ?? null;

/** A doc's fields as they stand, `null` for each one unset. @param {Pick<DocRecord, 'fields'>} d */
export const fields_of = (d, names = DOC_FIELDS) =>
  /** @type {DocFields} */ (Object.fromEntries(names.map((f) => [f, field_of(d, f)])));

export const id_of = (/** @type {Kind} */ kind, /** @type {Key} */ key) => /** @type {DocId} */ (wire_id({ kind, key }));
export const split = /** @type {(id: DocId) => [Kind, Key]} */ (parse_wire_id);
export const same = (/** @type {unknown} */ a, /** @type {unknown} */ b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Completes a change that brings a doc whole, for a reader that may hold nothing of it: adds the doc's members, `[]`
 * once cleared, `fields`, and whether it is deriving. The hub and its sources build every such change here.
 * @template {Ref} C
 * @param {C} c the change, written into
 * @param {{doc: Pick<DocRecord, 'members' | 'deriving'>, fields: DocFields}} from the doc and its fields to add
 * @returns {C & Pick<TxChange, 'members' | 'deriving' | keyof DocFields>}
 */
export const complete_change = (c, { doc, fields }) => Object.assign(c, Array.isArray(doc.members) ? { members: doc.members } : {},
  fields, doc.deriving === true ? { deriving: true } : {});

/**
 * The change that brings a doc held whole, with the fields it has.
 * @template D the data as its holder declares it
 * @param {Pick<DocRecord, 'kind' | 'key' | 'members' | 'fields' | 'deriving'> & {data: D}} d
 */
export const whole_change = (d) =>
  complete_change({ kind: d.kind, key: d.key, ...(d.data === undefined ? {} : { data: d.data }) }, { doc: d, fields: d.fields });

/**
 * The actor a change names when it merges what several did to a doc: the last one other than the connection's own, if
 * there is one, so the tab takes none of it for its own (wire § A change).
 * @param {Actor[]} actors those who made the merged changes, in order, at least one
 * @param {Actor} own the connection's actor
 */
export const actor_to_name = (actors, own) => actors.findLast((actor) => actor !== own) ?? own;

/**
 * A `tx` in the owner's name, at the version `source` has unless another is given.
 * @template C
 * @param {OwnerVersion} source one with an owner: nothing is sent in the name of a source that has none yet
 * @param {C[]} changes
 * @param {Version} [version]
 * @returns {TxMessage<C>}
 */
export const tx_of = (source, changes, { ver_base, ver_g } = source) => ({ type: 'tx', owner: source.owner, ver_base, ver_g, changes });

/** @param {Stream} st @returns {number} */
export const stream_end = (st) => st.items.at(-1)?.end ?? st.at;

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
