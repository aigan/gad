// The hub's ledger of standing flux edits and unanswered flux requests, reconciled across the hubs
// of a source.
//
// @tt-about memory-hub
import { id_of, same, split } from './hub-common.mjs';

/** @typedef {import('./hub.mjs').Kind} Kind */
/** @typedef {import('./hub.mjs').Key} Key */
/** @typedef {import('./hub.mjs').DocId} DocId */
/** @typedef {import('./hub.mjs').Actor} Actor */
/** @typedef {import('./hub.mjs').Field} Field */
/** @typedef {import('./hub.mjs').HubSource} HubSource */
/** @typedef {import('./hub.mjs').TxChange} TxChange */
/** @typedef {ReturnType<import('./hub.mjs').Hub['connect']>} Connection */
/**
 * @typedef {object} LedgerHost What a ledger asks of its hub.
 * @property {(source: HubSource, kind: Kind, key: Key, connections: Connection[]) => void} send_flux sends
 *   connections their view of a doc's marks
 * @property {(conn: Connection, fluxed: string[]) => void} leave_later ends a closed connection's edits of
 *   the fields `fluxed` after the hub's delay
 */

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
 * @property {string} f its key of `FluxLedger.#fluxers`
 * @property {number} serial higher for a later request, also between the hubs of one source
 * @property {Edit[]} before this hub's edits when it came
 * @property {Edit[]} edits this hub's edits it left. `before` and `edits` are both empty in a request
 *   `#answered` sends, which changes no edit.
 * @property {boolean} left whether `Hub.#left` sent it: a refusal of that one is final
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
// `FluxLedger.#edits_elsewhere`.
const newest_first = (/** @type {{own: Edit[], others: Edit[]}} */ { own, others }) =>
  [...own.filter((e) => !e.moved), ...others].sort((a, b) => b.serial - a.serial);
// What a connection is shown of a field the owner holds `mark` for: that mark, unless the connection
// wrote it or the newest of `standing`. Then it is the newest standing edit besides its own. While a
// newer edit is unanswered, the owner's mark is an older one's, which can have ended since: its writer
// is then found in `requested`, from `FluxLedger.#requested_edits`.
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
export const flux_key_parts = (/** @type {string} */ f) => /** @type {[DocId, Field]} */ (JSON.parse(f));

/** One hub's edits and requests. It reads those of the other hubs of a source through each hub's `ledger`. */
export class FluxLedger {
  /** @type {Map<string, Edit[]>} */ #fluxers = new Map(); // [doc id, field] → standing edits, newest first
  /** @type {Set<FluxRequest>} */ #unanswered = new Set(); // flux requests their source has not answered, oldest first
  /** @type {LedgerHost['send_flux']} */ #send_flux;
  /** @type {LedgerHost['leave_later']} */ #leave_later;

  /** @param {LedgerHost} host */
  constructor({ send_flux, leave_later }) {
    this.#send_flux = send_flux;
    this.#leave_later = leave_later;
  }

  /** The keys of the fields `conn` has a standing edit of. @param {Connection} conn @returns {string[]} */
  fields_of(conn) {
    return [...this.#fluxers].filter(([, edits]) => edits.some((e) => e.conn === conn)).map(([f]) => f);
  }

  /** @param {string} f a key from `fields_of` @param {Connection} conn @returns {boolean} */
  has_edit(f, conn) { return this.#edits_of(f).some((e) => e.conn === conn); }

  // One mark per field crosses the source hop. Keep the others here so ending one edit
  // reveals the previous one, and each writer can see the newest edit besides its own.
  /**
   * @param {HubSource} source
   * @param {Connection} conn
   * @param {Kind} kind
   * @param {Key} key
   * @param {{field: Field, value: unknown}} mark `value` undefined takes the mark back
   */
  edit(source, conn, kind, key, { field, value }) {
    const id = id_of(kind, key);
    const f = flux_key(id, field);
    const before = this.#edits_of(f);
    const others = this.#edits_elsewhere(source, id, f);
    const previous = newest_first({ own: before, others })[0];
    const edits = before.filter((e) => e.conn !== conn);
    const own = before.find((e) => e.conn === conn);
    // A tab told `offline` resends its edit while its old connection is still answering.
    const left_by_closed = (/** @type {Edit['mark']} */ mark) => (/** @type {Edit} */ e) => (e.conn.closed || e.conn.offline) && !e.moved && same(e.mark, mark);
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
    if (edits.length) this.#fluxers.set(f, edits); else this.#fluxers.delete(f);
    const accepted = () => {
      if (!same(previous?.mark, standing?.mark)) return;
      // The owner committed nothing. Only the writers of the old and the new newest edit, on any hub,
      // can see a difference.
      const [was, now] = [newest_first({ own: before, others }), newest_first({ own: edits, others: others_left })];
      const writers = new Set([was[0], now[0]].flatMap((e) => (e ? [e.conn] : [])));
      for (const c of writers) if (!same(other_edit(was, c), other_edit(now, c))) c.hub.ledger.#send_flux(source, kind, key, [c]);
    };
    if (sent) {
      const left = conn.closed; // whether `Hub.#left` sends this: a tab's own request comes while it is open
      const request = { f, serial: ++last_edit, before, edits, left, held: previous, latest: standing };
      this.#unanswered.add(request);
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
    if (!conn.closed) source.commit_pending(); // `Hub.#left` commits the closed tab's fields together
    accepted();
  }

  // A removed doc keeps no mark at its source, so none of its edits stands here, nor is one restored
  // when a request made before the removal is refused. The owner takes a request still open here after
  // the removal, and can accept it on the doc made again. So its `latest` is kept: `#answered` then
  // finds that mark held with no edit behind it, and takes it back.
  /** @param {DocId} id */
  forget_edits(id) {
    for (const f of this.#fluxers.keys()) if (flux_key_parts(f)[0] === id) this.#fluxers.delete(f);
    for (const request of this.#unanswered) {
      if (flux_key_parts(request.f)[0] !== id) continue;
      request.before.length = 0;
      request.held = undefined;
    }
  }

  // The owner's mark of a field is the newest edit of every hub on the source, and goes to each
  // connection but its writer, who is shown the newest edit besides its own (`mark_shown`), on
  // whichever hub that is.
  /** @param {Connection} conn @param {HubSource} source @param {TxChange} c @returns {TxChange} */
  others_flux(conn, source, c) {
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

  // Takes a refused request's edit back out of `#fluxers`. Only what that request did is undone: the
  // other edits, those of closed connections included, stand until their `Hub.#left`, and so does one it
  // took over from another hub.
  /**
   * @param {HubSource} source
   * @param {Connection} conn
   * @param {string} f a key of `#fluxers`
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
      if (current.length) this.#fluxers.set(f, current); else this.#fluxers.delete(f);
      // Once another hub took this edit over, the one before it is left to the edit there (`#unmake_edit`).
      const prior = mine?.moved ? undefined : prior_edit(conn, { before, edits });
      if (prior) prior.conn.hub.ledger.#restore_edit(f, prior);
    }
    const now = view(this.#edits_of(f));
    // The owner committed nothing, so only a writer, on any hub, can be shown another mark than before.
    const mark = source.docs.get(id)?.fields.flux?.[field];
    const writers = new Set([...was.standing, ...now.standing, ...requested].map((e) => e.conn));
    for (const c of writers) {
      if (!same(mark_shown(c, mark, was), mark_shown(c, mark, now))) c.hub.ledger.#send_flux(source, kind, key, [c]);
    }
  }

  // Has an edit made on this hub stand again, once the one that replaced it or took it over is refused.
  /** @param {string} f a key of `#fluxers` @param {Edit} edit */
  #restore_edit(f, edit) {
    edit.moved = false;
    const edits = [...this.#edits_of(f)];
    if (!edits.includes(edit)) put_back(edits, edit);
    this.#fluxers.set(f, edits);
    // Its delay may have passed, or its close not listed the field, while the other held its place.
    if (edit.conn.closed) this.#leave_later(edit.conn, [f]);
  }

  // Ends an answered request, and has the owner hold the newest standing edit once no request of the
  // field is open. The answer says which mark the owner holds: `latest` when it accepted, `held` when
  // it refused. A refusal can have changed which edit is the newest since the last request went out,
  // and an edit below an open request's ends without a word to the owner. While requests are open the
  // mark held is only passed on to them, as what is sent now would undo what the later ones ask.
  // The owner takes requests in order, so the ones before an accepted one no longer change its mark.
  // What is sent here is itself a request in `#unanswered`: its doc can be removed and made again before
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
    this.#unanswered.delete(request);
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
        this.#unanswered.add(again);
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
   * @param {FluxRequest} refused still in `#unanswered`
   */
  #unmake_edit(source, conn, refused) {
    const { f, before, edits, left } = refused;
    const mine = edits.find((e) => e.conn === conn);
    if (!mine && left) return; // `#refused_edit` puts back no edit that `Hub.#left` withdrew
    const prior = prior_edit(conn, { before, edits });
    const all = [...this.#unanswered];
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
      for (const request of hub.ledger.#unanswered) for (const e of request.edits) if (e.took === mine) e.took = prior;
    }
  }

  // This hub's standing edits of a field, newest first.
  /** @param {string} f a key of `#fluxers` @returns {Edit[]} */
  #edits_of(f) { return this.#fluxers.get(f) ?? []; }

  // The standing edits of a field on the other hubs of `source`, as after an upgrade in one process.
  // A removed doc has none: its mark can only be taken back.
  /** @param {HubSource} source @param {DocId} id @param {string} f a key of `#fluxers` @returns {Edit[]} */
  #edits_elsewhere(source, id, f) {
    if (!source.docs.has(id)) return [];
    return [...source.hubs].flatMap((hub) => (hub.ledger === this ? [] : hub.ledger.#edits_of(f))).filter((e) => !e.moved);
  }

  // Unanswered flux requests of a field on every hub of `source`, in send order.
  /** @param {HubSource} source @param {string} f a key of `#fluxers` @returns {FluxRequest[]} */
  #open_flux(source, f) {
    const ledgers = new Set([...Array.from(source.hubs, (hub) => hub.ledger), this]); // this one too once its hub is detached
    return [...ledgers].flatMap((l) => [...l.#unanswered].filter((r) => r.f === f)).sort((a, b) => a.serial - b.serial);
  }

  // The edits that the unanswered requests of a field name, on every hub of `source`. An edit replaced
  // or withdrawn stands no more, but the owner can hold its mark until they are answered.
  /** @param {HubSource} source @param {string} f a key of `#fluxers` @returns {Edit[]} */
  #requested_edits(source, f) {
    return this.#open_flux(source, f).flatMap((r) => [...r.before, r.held, r.latest]).filter((e) => e !== undefined);
  }
}
