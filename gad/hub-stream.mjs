// Sends a doc's stream in parts (wire rules 19 and 20): a `PartTransfers` for each of a hub's connections, which
// keeps the transfers under way and the appends their actions wait for.
//
// @tt-about memory-hub
import { id_of, split, stream_end, tx_of } from './hub-common.mjs';

/**
 * @import {Actor, DocId, DocRecord, HubSource, OwnerVersion, Stream, StreamPart, TxChange,
 *   TxMessage} from './hub-common.mjs'
 */
/** @typedef {Parameters<import('./hub.mjs').Hub['receive']>[0]} Connection */

/**
 * @typedef {object} TransferHost What a connection's transfers ask of its hub.
 * @property {(conn: Connection, id: DocId) => HubSource | undefined} source_of_doc the source that last sent the doc
 *   to the connection, else the doc's source
 * @property {(conn: Connection, tx: TxMessage) => void} send
 * @property {(run: Promise<void>) => void} track counts a transfer as the hub's work
 * @property {{part_bytes: number, part_items: number}} limits read at each part
 */
/**
 * Items a transfer has still to send, up to the offset `end`: those the commit at `version` appended and, when
 * `with_earlier`, those of any commit before it. `failed` resolves to whether they will not be sent. `at` and `by` are
 * the offset the commit appended from and who appended, when it named an actor.
 * @typedef {{stream: string, at?: number, end: number, by?: Actor, version: OwnerVersion, with_earlier: boolean,
 *   failed: Promise<boolean>, resolve: (failed: boolean) => void}} PendingAppend
 */
/** @typedef {{run: Promise<void>, pending_appends: Set<PendingAppend>}} PartsTransfer */

const utf8 = new TextEncoder();

// How long before the buffer is looked at again, when the transport gives no `drained` signal or one that left too
// much held.
const BUFFER_RECHECK_MS = 10;
// A timer turn, so that I/O runs: awaiting a `drained()` that is already resolved lets none run.
export const wait_for_buffer_recheck = () => new Promise((resolve) => setTimeout(resolve, BUFFER_RECHECK_MS).unref?.());

/** Whether `offset` is an item boundary, the only place a tab can hold. @param {Stream} st @param {number} offset */
const is_item_boundary = (st, offset) => offset === st.at || st.items.some((x) => x.end === offset);

// Whether `st` can go on from the offset `held`: it is of this stream, at an item boundary.
/** @param {Stream} st @param {{stream: string, end: number} | undefined} held @returns {held is {stream: string, end: number}} */
const holds_place = (st, held) => held?.stream === st.id && is_item_boundary(st, held.end);

// One part of a stream from `from` (wire rule 20), always with one item when any is left. It ends before an item that
// passes `until`, an item boundary above `from`.
/** @param {Stream} st @param {number} from @param {{part_bytes: number, part_items: number}} limits @param {number} [until] @returns {StreamPart} */
function stream_part(st, from, { part_bytes, part_items }, until = Infinity) {
  let i = from === st.at ? 0 : st.items.findIndex((x) => x.end === from) + 1;
  /** @type {unknown[]} */
  const items = [];
  let bytes = 1; // 2 bytes of array brackets, minus 1: each item's size below counts a comma, and the first has none
  let end = from;
  for (; i < st.items.length; i++) {
    const size = utf8.encode(JSON.stringify(st.items[i].item)).length + 1;
    if (items.length && (items.length >= part_items || bytes + size > part_bytes || st.items[i].end > until)) break;
    items.push(st.items[i].item);
    bytes += size;
    end = st.items[i].end;
  }

  /** @type {StreamPart} */
  const part = { stream: st.id, at: from, end, items };
  if (i < st.items.length) part.more = true;
  return part;
}

/** @param {Omit<PendingAppend, 'failed' | 'resolve'>} append @returns {PendingAppend} */
function new_pending_append(append) {
  const { promise, resolve } = /** @type {PromiseWithResolvers<boolean>} */ (Promise.withResolvers());
  return { ...append, failed: promise, resolve };
}

// Whether a pending append may hold items that the commit at `version` appended. With `with_earlier`, a version of
// another run of the owner counts as earlier: the stream goes on when its owner starts again (wire rule 19).
/** @param {PendingAppend} pending_append @param {OwnerVersion} version */
function may_hold_items_of({ version: last, with_earlier }, version) {
  const earlier = version.ver_base !== last.ver_base || version.ver_g < last.ver_g;
  return version.owner === last.owner && (earlier ? with_earlier : version.ver_g === last.ver_g);
}

// Who appended the items from `from` of the stream, up to which offset that holds, and the version of the oldest commit
// among them. Only a range a live commit appended names an actor, and adjoining ranges of one actor count as one.
// `note_append` takes the ranges as the commits come, so they are in the order of their offsets and versions.
/** @param {Set<PendingAppend>} pending_appends @param {string} stream @param {number} from
 *   @returns {{by?: Actor, until: number, version?: OwnerVersion}} */
function actor_of_part(pending_appends, stream, from) {
  let by;
  let version;
  let until = Infinity;
  for (const a of pending_appends) {
    if (a.stream !== stream || a.by === undefined || a.end <= from) continue;
    if (by === undefined) {
      if (a.at > from) return { until: a.at };
      ({ by, version } = a);
    } else if (a.by !== by || a.at > until) break;
    until = a.end;
  }
  return { by, until, version };
}

/** One connection's transfers of the rest of its docs' streams (wire rule 20). */
export class PartTransfers {
  /** @type {Connection} */ #conn;
  /** @type {TransferHost} */ #host;
  /** @type {Map<DocId, PartsTransfer>} */ #transfers = new Map();
  /** @type {Promise<void>} the previous drain and send of one part on this connection */ #turn = Promise.resolve();

  /** @param {Connection} conn @param {TransferHost} host */
  constructor(conn, host) {
    this.#conn = conn;
    this.#host = host;
  }

  /** @param {DocId} id */
  has(id) { return this.#transfers.has(id); }

  /** Settles once the transfer of the doc under way ends. @param {DocId} id */
  run_of(id) { return this.#transfers.get(id)?.run; }

  // Rule 19: the stream goes on from the offset the tab holds, when that is a place in it, else from its start.
  /** @param {DocId} id @param {Stream | undefined} stream @param {{stream: string, end: number} | undefined} offset */
  resume_at(id, stream, offset) {
    if (stream && holds_place(stream, offset)) {
      this.#conn.streams.set(id, { stream: offset.stream, end: offset.end });
    } else this.#conn.streams.delete(id);
  }

  // Whether the rest of the doc's stream can be left to `send_parts`: a transfer of it is under way, or the
  // connection tells when its socket has drained.
  /** @param {DocId} id */
  #can_send_in_parts(id) {
    return this.#transfers.has(id) || Boolean(this.#conn.drained_fn && this.#conn.buffered_fn);
  }

  // A doc sent whole carries one part of its stream (rule 19). An empty append keeps what the tab holds while the
  // rest waits for the socket.
  /** @param {TxChange} c @param {DocRecord} d */
  with_stream(c, d) {
    if (!d.stream) return;
    const id = id_of(d.kind, d.key);
    const sent = this.#conn.streams.get(id);
    const same_stream = holds_place(d.stream, sent);
    const from = same_stream ? sent.end : d.stream.at;
    const left_to_parts = same_stream && from < stream_end(d.stream) && this.#can_send_in_parts(id);
    c.append = left_to_parts
      ? { stream: d.stream.id, at: from, end: from, items: [], more: true }
      : stream_part(d.stream, from, this.#host.limits);
  }

  // Fits the stream of a committed change `c` of the doc `d` to what the connection was sent. An append starts where
  // the stream was sent to (rule 19), or waits in `send_parts` for the socket. With the whole stream sent, no part
  // follows, so an empty append goes in this tx: it can end `deriving`. Returns whether `send_parts` has to send the
  // append.
  /** @param {TxChange} c @param {DocRecord | undefined} d @param {() => void} make_change_whole */
  fit_stream(c, d, make_change_whole) {
    if (!c.append && !('data' in c)) return false;
    const id = id_of(c.kind, c.key);
    const sent = this.#conn.streams.get(id);
    let left_to_parts = false;
    if (c.append && !('data' in c)) {
      // With no transfer under way, parts take over only from a place the tab holds.
      if (sent?.end !== stream_end(d.stream) && this.#can_send_in_parts(id)
        && (this.#transfers.has(id) || (sent?.stream === c.append.stream && holds_place(d.stream, sent)))) {
        left_to_parts = true;
        delete c.append;
      } else if (sent?.stream !== c.append.stream || sent.end !== c.append.at) make_change_whole();
    }
    if ('data' in c) { delete c.append; this.with_stream(c, d); }
    else if (c.append) c.append = stream_part(d.stream, sent.end, this.#host.limits);
    return left_to_parts;
  }

  // Sends the rest of a doc's stream, one part a `tx` (rule 20). While its transfer stands, `relay` leaves appends
  // to it. `whole_from` is given when the doc was just sent whole, and is its source. The rest of the stream can then
  // include items appended by commits made before the connection subscribed the doc. The pending append noted here
  // covers those commits too, so that their actions' results wait for the items (rule 10).
  /** @param {DocId} id @param {HubSource} [whole_from] */
  send_parts(id, whole_from) {
    const conn = this.#conn;
    const under_way = this.#transfers.get(id);
    const pending_appends = under_way?.pending_appends ?? /** @type {PartsTransfer['pending_appends']} */ (new Set());
    const whole = whole_from?.docs.get(id);
    if (whole?.stream) pending_appends.add(new_pending_append({ stream: whole.stream.id, end: stream_end(whole.stream),
      version: { owner: whole_from.owner, ver_base: whole_from.ver_base, ver_g: whole.ver_g }, with_earlier: true }));
    if (under_way) return; // it sends the doc's stream as the connection now has it, from `conn.streams`

    const [kind, key] = split(id);
    // What is left to send now, or null. The stream is the one of the source that last sent the doc here: another
    // that holds the doc too can come before it among the hub's sources.
    const left = () => {
      if (conn.closed || !conn.subs.has(id)) return null;
      const source = this.#host.source_of_doc(conn, id);
      const d = source?.docs.get(id);
      const stream = d?.stream;
      const sent = conn.streams.get(id);
      return stream && conn.serves(d) && sent && sent.stream === stream.id && sent.end !== stream_end(stream) ? { source, d, stream, from: sent.end } : null;
    };
    const run = (async () => {
      try {
        // In a promise's turn, so the entry below is set before anything here can end it.
        await null;
        while (left()) {
          const before = this.#turn;
          const { promise, resolve } = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
          this.#turn = promise;
          try {
            await before;
            if (!left()) return;
            // A small write can refill the socket after the drain signal, before this turn resumes.
            await conn.drained_fn?.();
            while (left() && conn.drained_fn && conn.buffered_fn?.() > 0) {
              await wait_for_buffer_recheck();
              await conn.drained_fn();
            }
            const rest = left();
            if (!rest) return;
            const { source, d, stream, from } = rest;
            const { by, until, version } = actor_of_part(pending_appends, stream.id, from);
            const append = stream_part(stream, from, this.#host.limits, until);
            const sender = /** @type {OwnerVersion} */ (source);
            // The `tx` has the source's present version, and an answer naming it covers no older commit (rule 20).
            if (version && (version.ver_base !== sender.ver_base || version.ver_g !== sender.ver_g)) append.earlier = true;
            // The tab ends `deriving` on a newer version without the mark.
            this.#host.send(conn, tx_of(sender,
              [{ kind, key, append, ...(d.deriving ? { deriving: true } : {}), ...(by === undefined ? {} : { by }) }]));
          } finally { resolve(); }
        }
      } catch (e) {
        // The sub's `ready` and an action's `result` follow the last part (rule 20), which this connection will not
        // get: it closes, before anything waiting on the transfer goes on, and the tab resumes from its offset.
        console.error('gad hub:', e);
        conn.close({ code: 1013, why: 'slow reader' });
      } finally {
        this.#transfers.delete(id);
        // An append an action still waits for was not sent. That fails the action, unless the tab has unsubscribed
        // the doc and so is no longer due the items.
        const failed = conn.closed || conn.subs.has(id);
        for (const pending_append of pending_appends) pending_append.resolve(failed);
      }
    })().catch((e) => console.error('gad hub:', e));
    this.#transfers.set(id, { run, pending_appends });
    this.#host.track(run);
  }

  /**
   * Notes a commit's append to a stream still going out, unless the connection was already sent it.
   * @param {DocId} id @param {{stream: string, at: number, end: number, by?: Actor, version: OwnerVersion}} append
   */
  note_append(id, { stream, at, end, by, version }) {
    const transfer = this.#transfers.get(id);
    const sent = this.#conn.streams.get(id);
    if (!transfer || sent?.stream !== stream || sent.end >= end) return;
    transfer.pending_appends.add(new_pending_append({ stream, at, end, by, version, with_earlier: false }));
  }

  /** Settles the appends a sent `tx` carried to their end, or made moot. @param {TxMessage} tx */
  settle({ changes }) {
    for (const c of changes) {
      if (!c.append && !('data' in c) && !c.gone) continue;
      const pending_appends = this.#transfers.get(id_of(c.kind, c.key))?.pending_appends;
      for (const pending_append of pending_appends ?? []) {
        if (c.append?.stream === pending_append.stream && pending_append.end > c.append.end) continue;
        pending_appends.delete(pending_append);
        pending_append.resolve(false);
      }
    }
  }

  /**
   * Resolves, once the appends still to send of the commits at `versions` are settled, to whether each failed.
   * @param {OwnerVersion[]} versions @returns {Promise<boolean[]> | null} null when no transfer holds such items
   */
  failures_of(versions) {
    const awaited_appends = [...this.#transfers.values()].flatMap(({ pending_appends }) => [...pending_appends])
      .filter((pending_append) => versions.some((version) => may_hold_items_of(pending_append, version)));
    return awaited_appends.length ? Promise.all(awaited_appends.map((a) => a.failed)) : null;
  }
}
