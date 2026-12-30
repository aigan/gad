// The hub's ledger of standing flux edits and unanswered flux requests, reconciled across the hubs
// of a source.
//
// @tt-about flux-ledger
import { id_of, same, split } from './hub-common.mjs';

/** @import {Actor, Connection, DocId, Field, HubSource, Key, Kind, TxChange} from './hub-common.mjs' */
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
 * @property {HubSource} source the source of the copy of the doc it is on
 * @property {number} serial higher for a newer edit, also between the hubs of one source
 * @property {boolean} [moved] whether its tab goes on with it on another hub: it counts for nothing from then on
 * @property {boolean} [settled] whether it is no resend, so a closed connection's edit with its mark is another tab's
 * @property {Edit} [took] the edit on another hub it goes on with, until a request of this one is accepted
 * @property {number} [request] the `serial` of the flux request whose refusal undoes it. A resend that sends the
 *   owner nothing keeps that of the edit it copies
 */
let last_serial = 0; // the last `serial` given to an edit or a request: one count for all hubs of this process
/**
 * @typedef {object} FluxRequest A flux request its source has not answered.
 * @property {string} f its key of `FluxLedger.#standing_edits`
 * @property {number} serial higher for a later request, also between the hubs of one source
 * @property {Edit[]} before this hub's edits when it came
 * @property {Edit[]} edits this hub's edits it left. A request `#resend_newest_edit` sends changes none: both lists are empty
 * @property {boolean} left whether `Hub.#left` sent it: a refusal of that one is final
 * @property {Edit | undefined} held the edit whose mark the owner holds if it refuses this, of any hub, and
 *   possibly ended since. Correct once every earlier request is answered.
 * @property {Edit | undefined} latest the edit whose mark the owner holds if it accepts this, of any hub
 */
/** @param {Edit[]} edits @param {Connection} conn */
const other_mark = (edits, conn) => edits.find((e) => e.conn !== conn)?.mark;
// The newest edit with the mark a doc has for the field.
const edit_of = (/** @type {Edit[]} */ edits, /** @type {Edit['mark'] | undefined} */ mark) => edits.find((e) => same(e.mark, mark));
// The standing edits of a field on every hub of its source: one hub's `own`, and `others` from
// `FluxLedger.#edits_elsewhere`.
const standing_newest_first = (/** @type {{own: Edit[], others: Edit[]}} */ { own, others }) =>
  [...own.filter((e) => !e.moved), ...others].sort((a, b) => b.serial - a.serial);
// What a connection is shown of a field the owner holds `mark` for: that mark, unless the connection wrote it
// or has an edit in `standing`. Then it is the newest standing edit besides its own. The mark's edit can have
// ended while the owner still holds it: its writer is then found in `requested`.
const mark_shown = (/** @type {Connection} */ conn, /** @type {Edit['mark'] | undefined} */ mark,
  /** @type {{standing: Edit[], requested: Edit[]}} */ { standing, requested }) => {
  if (!mark) return undefined;
  const wrote_ended = !edit_of(standing, mark) && requested.some((e) => e.conn === conn && same(e.mark, mark));
  return wrote_ended || standing.some((e) => e.conn === conn) ? other_mark(standing, conn) : mark;
};

// The edit a request of `conn` replaced: the connection's from before, or the closed connection's
// that it took over, on this hub or on another.
const prior_edit = (/** @type {Connection} */ conn, /** @type {{before: Edit[], edits: Edit[]}} */ { before, edits }) =>
  before.find((e) => e.conn === conn) ?? before.find((e) => !edits.includes(e)) ?? edits.find((e) => e.conn === conn)?.took;
// Puts `prior` into `list` above the edits older than it.
function put_back_edit(/** @type {Edit[]} */ list, /** @type {Edit} */ prior) {
  const at = list.findIndex((e) => e.serial < prior.serial);
  list.splice(at < 0 ? list.length : at, 0, prior);
}
// An offline connection counts as closed here: a tab told `offline` resends its edit while its old connection
// is still answering.
const left_by_closed = (/** @type {Edit['mark']} */ mark) => (/** @type {Edit} */ e) =>
  (e.conn.closed || e.conn.offline) && !e.moved && same(e.mark, mark);
/**
 * This hub's edits of a field once `conn` has set `value`, or taken its mark back. Changes no edit. `taken` is the
 * edit on another hub that the result takes over. `left_there` is set to that same edit when `conn` had already
 * resent it here, before its connection to the other hub closed.
 * @param {Connection} conn
 * @param {{source: HubSource, value: unknown, before: Edit[], others: Edit[]}} change `value` undefined takes the mark
 *   back. `before` holds the standing edits of this hub, `others` those of the other hubs.
 */
function build_edits(conn, { source, value, before, others }) {
  const edits = before.filter((e) => e.conn !== conn);
  const edit_before = before.find((e) => e.conn === conn);

  // A tab can resend its edit here before its connection to another hub closes. The one it left there is over then.
  const left_there = edit_before && !edit_before.settled && !conn.closed
    ? others.find(left_by_closed(edit_before.mark)) : undefined;

  /** @type {Edit | undefined} */
  let elsewhere;
  if (value !== undefined) {
    const mark = { by: conn.actor, value };
    // A reconnect's resend replaces one closed connection's edit in place, on whichever hub that is (rule 22). What
    // a connection with an edit here already sends is newer, and no resend.
    const old = edit_before ? -1 : edits.findIndex(left_by_closed(mark));
    if (old >= 0) edits[old] = { ...edits[old], conn, settled: true, took: undefined };
    else {
      elsewhere = edit_before ? undefined : standing_newest_first({ own: [], others }).find(left_by_closed(mark));
      if (elsewhere) put_back_edit(edits, { ...elsewhere, conn, settled: true, took: elsewhere });
      else {
        const settled = edit_before !== undefined
          && (edit_before.settled === true || left_there !== undefined || !same(edit_before.mark, mark));
        edits.unshift({ conn, mark, source, serial: ++last_serial, settled });
      }
    }
  }

  return { edits, edit_before, left_there, taken: left_there ?? elsewhere };
}
// Several sources can hold one doc, each its own copy with its own marks, so a key names the source too.
/** @type {WeakMap<HubSource, number>} */ const source_numbers = new WeakMap(); // one for all hubs of this process
let last_source_number = 0;
const flux_key = (/** @type {HubSource} */ source, /** @type {DocId} */ id, /** @type {Field} */ field) => {
  if (!source_numbers.has(source)) source_numbers.set(source, ++last_source_number);
  // The parts may contain a newline or any other separator.
  return JSON.stringify([id, field, source_numbers.get(source)]);
};
const flux_key_parts = (/** @type {string} */ f) => /** @type {[DocId, Field, number]} */ (JSON.parse(f));
const log_take_back_failure = (/** @type {unknown} */ error, /** @type {Kind} */ kind, /** @type {Key} */ key, /** @type {Field} */ field) =>
  console.error('gad hub: could not take back flux:', error, kind, key, field);

/** One hub's edits and requests. It reads those of the other hubs of a source through each hub's `ledger`. */
export class FluxLedger {
  /** @type {Map<string, Edit[]>} */ #standing_edits = new Map(); // [doc id, field] → standing edits, newest first
  /** @type {Set<FluxRequest>} */ #unanswered_requests = new Set(); // oldest first
  /** @type {LedgerHost['send_flux']} */ #send_flux;
  /** @type {LedgerHost['leave_later']} */ #leave_later;
  // The edit whose mark a source kept when it was not brought to the newest standing one: its writer is found here.
  /** @type {Map<HubSource, Map<string, Edit>>} */ #kept = new Map();

  /** @param {LedgerHost} host */
  constructor({ send_flux, leave_later }) {
    this.#send_flux = send_flux;
    this.#leave_later = leave_later;
  }

  /** The keys of the fields `conn` has a standing edit of. @param {Connection} conn @returns {string[]} */
  fields_of(conn) {
    return [...this.#standing_edits.keys()].filter((f) => this.#has_edit(f, conn));
  }

  /** @param {string} f a key of `#standing_edits` @param {Connection} conn @returns {boolean} */
  #has_edit(f, conn) { return this.#edits_of(f).some((e) => e.conn === conn); }

  /**
   * Takes back the edits `conn` still has of the fields `fluxed`. A failure is logged and the rest go on.
   * @param {Connection} conn
   * @param {string[]} fluxed keys from `fields_of`
   * @returns {Set<HubSource>} those whose `edit` did not throw, for the caller to commit
   */
  end_edits(conn, fluxed) {
    /** @type {Set<HubSource>} */
    const sources = new Set();
    for (const f of fluxed) {
      if (!this.#has_edit(f, conn)) continue;
      const [id, field] = flux_key_parts(f);
      const [kind, key] = split(id);
      const { source } = this.#edits_of(f)[0];
      try {
        this.take_back(source, conn, kind, key, field);
        sources.add(source);
      } catch (error) { log_take_back_failure(error, kind, key, field); }
    }
    return sources;
  }

  /**
   * Takes back a connection's edit through `edit`. A refusal by the source is logged; what `edit` throws is the
   * caller's to handle.
   * @param {HubSource} source
   * @param {Connection} conn
   * @param {Kind} kind
   * @param {Key} key
   * @param {Field} field
   */
  take_back(source, conn, kind, key, field) {
    this.edit(source, conn, kind, key, { field, value: undefined })
      ?.catch((error) => log_take_back_failure(error, kind, key, field));
  }

  // The source of the copy `conn` has a standing edit of the field on.
  /** @param {Connection} conn @param {DocId} id @param {Field} field @returns {HubSource | undefined} */
  edited_source(conn, id, field) {
    for (const [f, edits] of this.#standing_edits) {
      const [edited_id, edited_field] = flux_key_parts(f);
      const mine = edited_id === id && edited_field === field && edits.find((e) => e.conn === conn);
      if (mine) return mine.source;
    }
    return undefined;
  }

  // Whether a tab that sends `value` is going on with an edit of `source`'s copy: a closed connection of its actor
  // left that mark there, on any hub of the source.
  /** @param {HubSource} source @param {Connection} conn @param {DocId} id @param {{field: Field, value: unknown}} mark */
  resends(source, conn, id, { field, value }) {
    const f = flux_key(source, id, field);
    const standing = [...this.#edits_of(f), ...this.#edits_elsewhere(source, f)];
    return standing.some(left_by_closed({ by: conn.actor, value }));
  }

  /**
   * Makes, replaces or takes back a connection's edit, and has the owner hold the newest that is left.
   * @param {HubSource} source
   * @param {Connection} conn
   * @param {Kind} kind
   * @param {Key} key
   * @param {{field: Field, value: unknown}} mark `value` undefined takes the mark back
   */
  edit(source, conn, kind, key, { field, value }) {
    const f = flux_key(source, id_of(kind, key), field);
    const before = this.#edits_of(f);
    const others = this.#edits_elsewhere(source, f);
    const newest_before = standing_newest_first({ own: before, others })[0];
    const { edits, edit_before, left_there, taken } = build_edits(conn, { source, value, before, others });

    const others_left = others.filter((e) => e !== taken);
    // Withdrawing an edit older than the newest of every hub leaves the owner's mark alone.
    const newest_after = standing_newest_first({ own: edits, others: others_left })[0];
    const sends = !newest_after || newest_after !== newest_before;
    // The owner holds a kept mark, not the newest, until it is sent another.
    const kept = [...this.#ledgers_of(source)].map((l) => l.#kept.get(source)?.get(f)).find(Boolean);
    const sent = sends
      ? source.flux(kind, key, field, { value: newest_after?.mark.value, actor: newest_after?.mark.by ?? conn.actor })
      : undefined;
    // Now `request.held` names it, or the owner holds it no more.
    if (sends) for (const l of this.#ledgers_of(source)) l.#kept.get(source)?.delete(f);

    const serial = ++last_serial; // of the request, when `sent`
    const edit_after = edits.find((e) => e.conn === conn);
    // An owner given nothing new still decides a resend's copy by the request of the edit it copies.
    if (edit_after && newest_after !== newest_before) edit_after.request = sent ? serial : undefined;

    // Only now, as a source that throws leaves every edit as it was, and before the owner's tx is filtered by them.
    if (taken) taken.moved = true;
    if (left_there) Object.assign(edit_before, { settled: true, took: left_there });
    if (edits.length) this.#standing_edits.set(f, edits); else this.#standing_edits.delete(f);

    const update_writers_if_mark_unchanged = () => {
      if (!same(newest_before?.mark, newest_after?.mark)) return;
      this.#send_flux_to_newest_writers(source, kind, key, { was: { own: before, others }, now: { own: edits, others: others_left } });
    };

    if (sent) {
      const left = conn.closed; // whether `Hub.#left` sends this: a tab's own request comes while it is open
      const request = { f, serial, before, edits, left, held: kept ?? newest_before, latest: newest_after };
      return this.#follow_request(source, conn, request, { sent, on_accepted: update_writers_if_mark_unchanged });
    }

    if (edit_after) edit_after.took = undefined;
    if (!conn.closed) source.commit_pending(); // `Hub.#left` commits the closed tab's fields together
    update_writers_if_mark_unchanged();
  }

  // Keeps a request of `conn` as unanswered until its source answers, and undoes it when that is a refusal.
  /**
   * @param {HubSource} source
   * @param {Connection} conn
   * @param {FluxRequest} request
   * @param {{sent: Promise<unknown>, on_accepted: () => void}} answer `sent` is what the source returned for the
   *   request. `on_accepted` is called once an accepted request has ended.
   * @returns {Promise<void>} rejects with the source's error when it refuses
   */
  #follow_request(source, conn, request, { sent, on_accepted }) {
    // Found now, as refusing an earlier request can change `request.edits`.
    const edit_after = request.edits.find((e) => e.conn === conn);
    this.#unanswered_requests.add(request);

    return sent.then(() => {
      if (edit_after) edit_after.took = undefined;
      this.#end_answered_request(source, request, true);
      on_accepted();
    }, (error) => {
      this.#take_back_refused_edit(source, conn, request);
      this.#unmake_edit_in_later_requests(source, conn, request);
      this.#end_answered_request(source, request, false);
      throw error;
    });
  }

  // The owner committed nothing: only the writers of the old and the new newest edit can see a difference.
  /**
   * @param {HubSource} source
   * @param {Kind} kind
   * @param {Key} key
   * @param {{was: {own: Edit[], others: Edit[]}, now: {own: Edit[], others: Edit[]}}} change
   */
  #send_flux_to_newest_writers(source, kind, key, change) {
    const was = standing_newest_first(change.was);
    const now = standing_newest_first(change.now);
    const writers = new Set([was[0], now[0]].flatMap((e) => (e ? [e.conn] : [])));
    for (const c of writers) if (!same(other_mark(was, c), other_mark(now, c))) c.hub.ledger.#send_flux(source, kind, key, [c]);
  }

  // Ends the edits of the copy of a doc that `source` removed. An open request keeps its `latest`, so that
  // `#end_answered_request` can take that mark back (flux-ledger).
  /** @param {HubSource} source @param {DocId} id */
  forget_edits(source, id) {
    for (const [f, edits] of this.#standing_edits) {
      if (edits[0].source === source && flux_key_parts(f)[0] === id) this.#standing_edits.delete(f);
    }
    const kept = this.#kept.get(source);
    for (const f of kept?.keys() ?? []) if (flux_key_parts(f)[0] === id) kept.delete(f);
    for (const request of this.#unanswered_requests) {
      const [edited_id, , source_number] = flux_key_parts(request.f);
      if (source_number !== source_numbers.get(source) || edited_id !== id) continue;
      request.before.length = 0;
      request.held = undefined;
    }
  }

  // A change with its flux as `conn` is shown it (`mark_shown`).
  /** @param {Connection} conn @param {HubSource} source @param {TxChange} c @returns {TxChange} */
  change_as_shown(conn, source, c) {
    if (!c.flux) return c;
    const id = id_of(c.kind, c.key);
    const flux = { ...c.flux };
    for (const field of /** @type {Field[]} */ (Object.keys(flux))) {
      const f = flux_key(source, id, field);
      const standing = standing_newest_first({ own: this.#edits_of(f), others: this.#edits_elsewhere(source, f) });
      const mark = mark_shown(conn, flux[field], { standing, requested: this.#requested_edits(source, f) });
      if (mark) flux[field] = mark; else delete flux[field];
    }
    return { ...c, flux: Object.keys(flux).length ? flux : null };
  }

  // Takes a refused request's edit back out of `#standing_edits`. Only what that request did is undone.
  /**
   * @param {HubSource} source
   * @param {Connection} conn
   * @param {FluxRequest} request
   */
  #take_back_refused_edit(source, conn, { f, serial, before, edits, left }) {
    const here = this.#edits_of(f);
    const mine = edits.find((e) => e.conn === conn);
    if (!mine && (left || here.some((e) => e.conn === conn))) return;

    const ledgers = this.#ledgers_of(source);
    // Resends that replaced the edit and sent the owner nothing: they are refused with it.
    const copies = [...ledgers].flatMap((l) => l.#edits_of(f)).filter((e) => e !== mine && e.request === serial);
    const requested = this.#requested_edits(source, f);
    const view = (/** @type {Edit[]} */ own) =>
      ({ standing: standing_newest_first({ own, others: this.#edits_elsewhere(source, f) }), requested });

    // Nothing is put back for an edit replaced or taken back since. A writer can still be shown its mark.
    const copied = copies.length > 0;
    const stands = !mine || copied || here.includes(mine);
    const was = view(stands ? here : [...here, mine]);
    for (const ledger of ledgers) ledger.#drop_edits(f, copies);
    if (stands) this.#roll_back_edit(conn, f, { before, edits, copied });

    this.#send_flux_where_mark_shown_changed(source, f, { was, now: view(this.#edits_of(f)) });
  }

  /** @param {string} f a key of `#standing_edits` @param {(Edit | undefined)[]} dropped */
  #drop_edits(f, dropped) {
    const left = this.#edits_of(f).filter((e) => !dropped.includes(e));
    if (left.length) this.#standing_edits.set(f, left); else this.#standing_edits.delete(f);
  }

  // Removes the edit a refused request of `conn` left on this hub, and restores the one it replaced.
  /**
   * @param {Connection} conn
   * @param {string} f a key of `#standing_edits`
   * @param {{before: Edit[], edits: Edit[], copied: boolean}} request `copied` when a resend's copy stood for it
   */
  #roll_back_edit(conn, f, { before, edits, copied }) {
    const mine = edits.find((e) => e.conn === conn);
    this.#drop_edits(f, [mine]);

    // If another hub's request has taken this edit over, do not restore the earlier edit here.
    // `#unmake_edit_in_later_requests` hands it to the edit on that hub, which restores it if its own request
    // is refused.
    const prior = mine?.moved && !copied ? undefined : prior_edit(conn, { before, edits });
    if (prior) prior.conn.hub.ledger.#restore_edit(f, prior);
  }

  // The owner committed nothing, so only a writer, on any hub, can be shown another mark than before.
  /**
   * @param {HubSource} source
   * @param {string} f a key of `#standing_edits`
   * @param {{was: {standing: Edit[], requested: Edit[]}, now: {standing: Edit[], requested: Edit[]}}} views
   */
  #send_flux_where_mark_shown_changed(source, f, { was, now }) {
    const [id, field] = flux_key_parts(f);
    const [kind, key] = split(id);
    const mark = source.docs.get(id)?.fields.flux?.[field];
    const writers = new Set([...was.standing, ...now.standing, ...was.requested].map((e) => e.conn));
    for (const c of writers) {
      if (!same(mark_shown(c, mark, was), mark_shown(c, mark, now))) c.hub.ledger.#send_flux(source, kind, key, [c]);
    }
  }

  // Has an edit made on this hub stand again, once the one that replaced it or took it over is refused.
  /** @param {string} f a key of `#standing_edits` @param {Edit} edit */
  #restore_edit(f, edit) {
    edit.moved = false;
    const edits = [...this.#edits_of(f)];
    if (!edits.includes(edit)) put_back_edit(edits, edit);
    this.#standing_edits.set(f, edits);
    // While another edit stood in its place, this edit's delay may already have run out, or its field may have
    // been left out when its connection closed. So the delay starts again.
    if (edit.conn.closed) this.#leave_later(edit.conn, [f]);
  }

  // Ends an answered request. Once no request of the field is open, has the owner hold the newest standing
  // edit (flux-ledger).
  /** @param {HubSource} source @param {FluxRequest} request @param {boolean} accepted */
  #end_answered_request(source, request, accepted) {
    const { f, latest } = request;
    const open = this.#unanswered_requests_of(source, f);
    const at = open.indexOf(request);
    this.#unanswered_requests.delete(request);
    const held = accepted ? latest : request.held;
    if (accepted) for (const earlier of open.slice(0, at)) earlier.held = earlier.latest = held;
    if (at + 1 < open.length) open[at + 1].held = held;
    if (open.length > 1) return;

    this.#resend_newest_edit(source, f, { held, latest });
  }

  // Sends the owner the newest standing edit of a field, unless it holds that mark or has just refused it.
  /**
   * @param {HubSource} source
   * @param {string} f a key of `#standing_edits`
   * @param {{held: Edit | undefined, latest: Edit | undefined}} answered of the last request answered
   */
  #resend_newest_edit(source, f, { held, latest }) {
    const [id, field] = flux_key_parts(f);
    const newest = standing_newest_first({ own: this.#edits_of(f), others: this.#edits_elsewhere(source, f) })[0];
    let kept = this.#kept.get(source);
    if (!kept) this.#kept.set(source, kept = new Map());
    if (held && newest?.mark !== held.mark) kept.set(f, held); else kept.delete(f);
    if (newest?.mark === held?.mark || newest?.mark === latest?.mark) return;

    const [kind, key] = split(id);
    try {
      // Without a newest edit, the mark of `held` is taken back: the two differ.
      const sent = source.flux(kind, key, field, { value: newest?.mark.value, actor: (newest ?? held).mark.by });
      if (sent) {
        /** @type {FluxRequest} */
        const again = { f, serial: ++last_serial, before: [], edits: [], left: false, held, latest: newest };
        this.#unanswered_requests.add(again);
        // A source that refuses this too keeps what it holds, unless the newest edit has changed since.
        sent.then(() => this.#end_answered_request(source, again, true), (e) => {
          console.error('gad hub: flux resend refused:', e, id, field);
          this.#end_answered_request(source, again, false);
        });
      } else kept.delete(f); // taken at once: the owner holds the newest mark
      source.commit_pending();
    } catch (e) { console.error('gad hub: flux resend failed:', e, id, field); }
  }

  // Undoes a refused request in the later unanswered requests of its field too, so that refusing one of those
  // restores no mark the owner never accepted: the refused edit is taken out, and the one it replaced or withdrew
  // is put back. A resend's copy of the refused edit goes with it, also from the requests of the other hubs. An
  // edit on another hub that took the refused one over has the one before it to put back instead.
  /** @param {HubSource} source @param {Connection} conn @param {FluxRequest} refused */
  #unmake_edit_in_later_requests(source, conn, refused) {
    const { f, before, edits, left } = refused;
    const mine = edits.find((e) => e.conn === conn);
    if (!mine && left) return; // `#take_back_refused_edit` puts back no edit that `Hub.#left` withdrew

    const prior = prior_edit(conn, { before, edits });
    // Only a refused edit has copies, and a resend can leave one on another hub. A withdrawal left none.
    for (const request of mine ? this.#unanswered_requests_of(source, f) : this.#unanswered_requests) {
      if (request.f !== f || request.serial <= refused.serial) continue;
      for (const list of [request.before, request.edits]) {
        if (mine) {
          const at = list.findIndex((e) => e.request === refused.serial);
          if (at < 0) continue;
          list.splice(at, 1);
        }
        // Where the connection has a newer edit, that one has replaced it.
        if (prior && !list.includes(prior) && !list.some((e) => e.conn === conn)) put_back_edit(list, prior);
      }
    }

    if (!mine?.moved) return;
    for (const hub of source.hubs) {
      for (const request of hub.ledger.#unanswered_requests) for (const e of request.edits) if (e.took === mine) e.took = prior;
    }
  }

  // This hub's standing edits of a field, newest first.
  /** @param {string} f a key of `#standing_edits` @returns {Edit[]} */
  #edits_of(f) { return this.#standing_edits.get(f) ?? []; }

  // The standing edits of a field on the other hubs of `source`, as after an upgrade in one process.
  // A removed doc has none: its mark can only be taken back.
  /** @param {HubSource} source @param {string} f a key of `#standing_edits` @returns {Edit[]} */
  #edits_elsewhere(source, f) {
    const [id] = flux_key_parts(f);
    if (!source.docs.has(id)) return [];
    return [...source.hubs].flatMap((hub) => (hub.ledger === this ? [] : hub.ledger.#edits_of(f)))
      .filter((e) => !e.moved);
  }

  // The ledgers of every hub of `source`, and this one, also once its hub is detached.
  /** @param {HubSource} source @returns {Set<FluxLedger>} */
  #ledgers_of(source) { return new Set(Array.from(source.hubs, (hub) => hub.ledger)).add(this); }

  // Unanswered flux requests to `source` of a field on every hub of it, in send order.
  /** @param {HubSource} source @param {string} f a key of `#standing_edits` @returns {FluxRequest[]} */
  #unanswered_requests_of(source, f) {
    return [...this.#ledgers_of(source)].flatMap((l) => [...l.#unanswered_requests].filter((r) => r.f === f))
      .sort((a, b) => a.serial - b.serial);
  }

  // The edits whose mark the owner may hold though they stand no more, of every hub of `source`: those the
  // unanswered requests of the field name, and the one it kept.
  /** @param {HubSource} source @param {string} f a key of `#standing_edits` @returns {Edit[]} */
  #requested_edits(source, f) {
    const kept = Array.from(this.#ledgers_of(source), (l) => l.#kept.get(source)?.get(f));
    return [...this.#unanswered_requests_of(source, f).flatMap((r) => [...r.before, r.held, r.latest]), ...kept].filter((e) => e !== undefined);
  }
}
