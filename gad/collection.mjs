// The collection: a doc whose membership is an ordered list of pointers to
// other docs, and the reader's view of it. `combined(viewer)` gives a row for
// every member, tagged added, changed, removed or current from the list the tab
// accepted and the members' own versions; a member whose data has not arrived
// is a row whose doc says it is loading. The reader's own addition is a row of
// the new list, tagged new, until the source's membership lists it.
// `membership(viewer)` gives the same rows without the docs, for a reader a
// member's change should not run again. A viewer's
// pointer hold keeps rows where they were while the reader is in the list. The wire
// carries the membership as `members` (protocol/wire.md). guide/12-collection-rows.html
// and guide/13-tentative-rows.html show a collection running.
//
// @tt-about collection
import { world } from './engine.mjs';
import { number_action_error } from './actions.mjs';
import { ACTION_DEADLINE_MS, Doc, data_changed, doc_id, gad_error, gad_of as book_record, report_change, reserve_names, source_error } from './doc.mjs';
import { MAX_TIMER_MS } from './wire.mjs';

const { observable, transaction, withoutRecording } = world;

/** @typedef {import('./doc.mjs').ActionOptions} ActionOptions */
/** @typedef {import('./doc.mjs').Book} Book */
/** @typedef {import('./doc.mjs').Ref} Ref */
/** @typedef {import('./store.mjs').Store} Store */
/** @typedef {'added'|'removed'|'current'|'new'} Tag */
/** @typedef {Readonly<{id: string, kind: string, key: string, tag: Tag, held: boolean}>} Row */
/** @typedef {Readonly<{id: string, kind: string, key: string, removed?: boolean}>} AdoptedRef */
/** @typedef {{membership(): {rows: readonly Row[]}|undefined}} Members */
/**
 * The facts of a range that a collection view's draws read.
 * @typedef {{gone: boolean, members: readonly Ref[]|undefined, baseline: readonly Ref[]|undefined,
 *   acknowledged: boolean, new_members: readonly Ref[], has_more: boolean|undefined}} RangeFacts
 */
/**
 * Gad's untracked record of one observable, with what a collection, a member or a viewer keeps in it.
 * @typedef {Partial<Book> & {adding?: Map<string, {timer: ReturnType<typeof setTimeout>|null, unanswered: number,
 *   deadline: number|null}>, removed?: Set<string>, initial_members?: readonly Ref[],
 *   held_ids?: Set<string>, holding?: Set<string>, view_sets?: Set<Collection[]>, projection?: RangeFacts,
 *   action_timer?: ReturnType<typeof setTimeout>}} CollectionRecord
 */

/** How long after a reader's own action its changes show while it holds the list. */
export const ACTION_WINDOW_MS = 1000;

const id_of = (/** @type {Ref} */ ref) => doc_id(ref);
// The stored form of a member ref, so `members` and `new_members` hold the same fields.
const frozen_ref = (/** @type {Ref} */ { kind, key }) => Object.freeze({ kind, key });
// A reader holds a doc by reading its `doc_db`: the store releases a doc nothing reads it from.
const hold = (/** @type {Doc} */ doc) => doc.doc_db;
const member_tag = (/** @type {Doc} */ doc) => data_changed(doc) ? 'changed' : 'current';

// What a collection keeps that no reader depends on is in Gad's untracked
// record (`gad_of`): per range, `held_ids`, the ids of the docs on which it
// wrote `held`, `removed`, the ids it was asked to hold, `view_sets`, the
// views that read it, since a removal from one range may still be present in
// another range of the same view, and `projection`, its facts for draws; per
// member doc, `holding`, the ids of the ranges that hold it; per collection,
// `adding`, the additions that wait for the source's membership, row id to
// `{timer, unanswered, deadline}`; per viewer, `action_timer`, its action-window
// timer.
const NONE = Object.freeze([]);
/** @type {(object: object) => CollectionRecord} */
const gad_of = book_record;

/**
 * The base class of a collection kind: a doc whose `members` the source sends
 * as `[{kind, key}]` in order. They are pointers: a member's data comes as
 * that doc's own change, pushed by the hub or asked for by the tab, in any
 * order with the list, and a member without data is loading.
 */
export class Collection extends Doc {
  static kind = 'collection';

  /** @param {string} key */
  constructor(key) {
    super(key);
    /** The members in order, `[{kind, key}]` frozen; `undefined` until the source sends them. */
    this.members = /** @type {readonly Ref[]|undefined} */ (undefined);
    /** The members the tab accepted: moved to the replaced list only while acknowledged. */
    this.old_members = /** @type {readonly Ref[]|undefined} */ (undefined);
    /** The reader's own additions the source's membership does not list yet, `[{kind, key}]` frozen. */
    this.new_members = /** @type {readonly Ref[]} */ (NONE);
  }

  /**
   * Add `member` (a doc or `{kind, key}`) to this list by action `name` on
   * `via`, this list unless another doc runs it. The row shows at once, tagged
   * `new`, and stays until the source's membership lists the member, whatever
   * owner answers the action. While a new row replaces a removed one, this
   * list, and in a view every range of it, lifts its hold on the member. A refused action has its error on `via`, and takes
   * the row away unless another add of the member is unanswered or answered. An
   * answered one the list still does not show after the action's deadline,
   * counted from when no add of the member is unanswered, takes it away with a
   * `transient` error on this list. Returns the action's promise.
   * @param {Ref} member
   * @param {string} name
   * @param {Record<string, unknown>} [params]
   * @param {ActionOptions & {via?: Doc}} [options]
   * @returns {Promise<unknown>}
   */
  add(member, name, params = {}, { via = this, ...options } = {}) {
    const ref = frozen_ref(member);
    const id = id_of(ref);
    const pending = (gad_of(this).adding ??= new Map());
    const listed = withoutRecording(() => listed_members(this)?.some((m) => id_of(m) === id) ?? false);
    // Every add of a member that waits shares one entry: the row goes only when all are refused.
    const entry = pending.get(id) ?? { timer: null, unanswered: 0, deadline: null };
    clearTimeout(entry.timer);
    const others = () => this.new_members.filter((m) => id_of(m) !== id);
    const publish = (/** @type {readonly Ref[]} */ next, /** @type {import('./doc.mjs').DocError|undefined} */ error = undefined) => {
      transaction(() => {
        this.new_members = Object.freeze(next);
        refresh_range_holds(this);
        report_change(this);
        this.update_range_metadata();
        // A read error is never replaced: the source alone clears that.
        if (error && withoutRecording(() => source_error(this)) === null) {
          this.store.set_facts(this, { error });
          number_action_error(this);
        }
      });
    };
    if (listed) pending.delete(id);
    else {
      entry.unanswered += 1;
      pending.set(id, entry);
      publish([...others(), ref]);
    }
    const drop = (/** @type {import('./doc.mjs').DocError|undefined} */ error) => {
      pending.delete(id);
      publish(others(), error);
    };
    const deadline = options.deadline ?? ACTION_DEADLINE_MS;
    const done = via.action(name, params, options);
    // Once no add is unanswered: an answered one gives the list its deadline, else the row goes.
    const settle = (/** @type {boolean} */ answered) => {
      if (listed || pending.get(id) !== entry) return;
      if (answered) entry.deadline = deadline;
      entry.unanswered -= 1;
      if (entry.unanswered > 0) return;
      const wait = entry.deadline;
      if (wait === null) drop();
      else {
        entry.timer = setTimeout(() => drop(gad_error('transient', `addition not seen in ${Math.round(wait / 1000)} s`, 'action')), Math.min(MAX_TIMER_MS, wait));
        entry.timer.unref?.();
      }
    };
    done.then(() => settle(true), () => settle(false));
    return done;
  }

  // The source's membership lists these: they are stored members now, no longer new.
  /** @param {readonly Ref[]} next */
  confirm_new(next) {
    if (this.new_members.length === 0) return;
    const left = removed_from({ accepted: this.new_members, current: next });
    if (left.length === this.new_members.length) return;
    const pending = gad_of(this).adding;
    for (const m of removed_from({ accepted: this.new_members, current: left })) {
      const id = id_of(m);
      clearTimeout(pending.get(id)?.timer);
      pending.delete(id);
    }
    this.new_members = Object.freeze(left);
  }

  has_data() { return super.has_data() || this.members !== undefined; }

  get takes_members() { return true; }

  membership_changed() {
    const members = this.members;
    const baseline = membership_baseline(this);
    return baseline !== undefined && !world.sameAsPreviousDeep(baseline, members);
  }

  /**
   * Store-internal, called by `store.apply` in its transaction: take the new
   * membership, keep the accepted list, and mark the members a surprise
   * removed and the rows still show as `held`. A change without `members`
   * keeps the list: while acknowledged, that list is the accepted one, and one
   * that acknowledges the list again lets go of the removed members, and one
   * that restores a gone list confirms the additions its kept members list.
   * @param {readonly Ref[]|undefined} members
   * @param {{surprise: boolean, was_acknowledged: boolean}} flags
   */
  apply_members(members, { surprise, was_acknowledged }) {
    const before = this.members;
    const next = members === undefined ? undefined : Object.freeze(members.map(frozen_ref));
    if (before !== undefined && was_acknowledged) {
      this.old_members = before;
      gad_of(this).initial_members = undefined;
    }
    if (next === undefined) {
      if (before === undefined) return;
      this.confirm_new(listed_members(this) ?? NONE);
      // `apply` acknowledged the list with this change, and a surprise takes that back after this call.
      if (!was_acknowledged && this.acknowledged && !surprise) this.write_held(new Set());
      return;
    }
    this.confirm_new(next);
    if (before === undefined) {
      // The first list supplies a comparison even when no acknowledged list has been replaced.
      if (!was_acknowledged || surprise) gad_of(this).initial_members = next;
      this.members = next;
      if (this.doc_db === undefined) this.acknowledged = true;
      if (gad_of(this).view_sets !== undefined) refresh_range_holds(this);
      return;
    }
    const accepted = membership_baseline(this) ?? before;
    this.members = next;
    // `this.acknowledged`, not `was_acknowledged`: a list that comes back after being gone
    // is acknowledged by `apply`, and then shows no removed row to hold.
    const shown_removed = surprise || !this.acknowledged ? removed_from({ accepted, current: next }) : [];
    this.write_held(new Set(shown_removed.map(id_of)));
  }

  /**
   * Accept the latest list here: removed rows leave, added rows show. Each member keeps its own
   * acknowledgement, so a member stays `changed` until that doc is acknowledged.
   */
  acknowledge() {
    transaction(() => {
      super.acknowledge();
      this.write_held(new Set());
      this.update_range_metadata();
    });
  }

  // Called inside the transaction publishing the range or changing an optimistic
  // row/acknowledgement. Draws observe these facts apart from the Doc, so track's
  // state watcher cannot turn a membership-only view into an eager reader.
  update_range_metadata() {
    const projection = gad_of(this).projection;
    if (!projection) return;
    const was_gone = projection.gone;
    Object.assign(projection, range_facts(this));
    if (was_gone !== this.gone) refresh_range_holds(this);
  }

  // Write `held` on exactly the docs in `ids`, clearing it where this collection wrote it before.
  /** @param {Set<string>} ids */
  write_held(ids) {
    gad_of(this).removed = ids;
    refresh_range_holds(this);
  }

  /** The member docs in order, or `undefined` before the membership arrives. Its reader holds the list. */
  get member_docs() {
    hold(this);
    const members = this.members;
    if (members === undefined) return undefined;
    const store = this.store;
    return Object.freeze(members.map((m) => store.doc(m.kind, m.key)));
  }

  /**
   * Which members there are, `{rows, held}`: the rows of `combined(viewer)`
   * without their docs. Before the membership arrives it is `undefined`, or,
   * after `add()`, the `new` rows alone, which no hold adopts.
   * Each row is `{id, kind, key, tag, held}`, tag `added`, `removed`, `current`
   * or `new`; it is never `changed`, which takes the member's own versions. Its
   * reader holds the list alone and reads no member, so a member's change does
   * not run it again; a change of the membership, of the list's
   * acknowledgement or of `viewer`'s hold does. A reader that draws a member's
   * data reads `store.doc(row.kind, row.key)` itself, which holds that member.
   * @param {Viewer} [viewer]
   */
  membership(viewer) {
    hold(this);
    const loading = this.members === undefined;
    if (loading && this.new_members.length === 0) return undefined;
    const rows = loading ? with_new([], this.new_members, new Set()) : member_rows(this);
    return held_rows(rows, loading ? null : viewer?.adopt?.(rows), (ref) => identity_row(ref, 'removed', true));
  }

  /**
   * The rows to draw, `{rows, held}`, or `undefined` before the membership
   * arrives unless `add()` has a row to show; `members` and `state` tell the
   * load. There is a row for every member, `{id, doc, tag, held}`, tag
   * `added`, `changed`, `removed` or `current`, and after them a row tagged
   * `new` for each of the reader's own additions the source's membership does
   * not list yet; a member without data is a row
   * too, and `row.doc.state` says whether it is loading or missing. Its reader
   * holds the list and every member, so any member's change runs it again;
   * `membership(viewer)` gives the same rows without the docs. While the
   * collection is unacknowledged,
   * the list it accepted and the current one merge: a member only in the
   * current one is `added`, one only in the accepted one `removed`, kept after
   * the member that preceded it. While `viewer` holds, the rows it adopted keep
   * their order, rows that arrived are left out and rows that left stay with
   * `held` true; `held` counts both, and reordered rows, for the reserved slot.
   * The kind of every row and pending addition must be registered: `combined`
   * throws `kind <name> is not registered` otherwise, while `membership` still
   * gives the rows.
   * @param {Viewer} [viewer]
   */
  combined(viewer) {
    const shown = this.membership(viewer);
    if (shown === undefined) return undefined;
    const store = this.store;
    for (const m of this.members ?? NONE) hold(store.doc(m.kind, m.key));
    for (const m of this.new_members) hold(store.doc(m.kind, m.key));
    return with_docs(store, shown, ({ id, held }, doc, tag) => ({ id, doc, tag, held }));
  }

  /** A pointer hold for one reader of this collection, to pass to `combined`. */
  viewer() {
    return observable(new Viewer(this));
  }
}
reserve_names(Collection);

/**
 * One reader's hold on a collection. While it holds, `combined(viewer)` keeps
 * the rows it adopted; `mark_action()` lifts the hold for `ACTION_WINDOW_MS`,
 * so the reader's own action shows. Call `hold()` and `release()` from the
 * list's pointer and focus events, and `dispose()` when the reader goes.
 */
export class Viewer {
  /** @param {Members} collection */
  constructor(collection) {
    this.collection = collection;
    this.holding = false;
    this.acting = false;
    /** The active hold's snapshot, or null when the viewer is showing live rows. */
    this.adopt = /** @type {ReturnType<typeof adopt_when_shown>|null} */ (null);
  }

  /** The pointer or focus entered the list: keep its rows as they are now. */
  hold() {
    if (this.holding && this.adopt?.() !== undefined) return;
    transaction(() => {
      this.holding = true;
      if (!this.acting) this.adopt = adopt_when_shown(this.collection);
    });
  }

  /** The pointer and focus left the list: show what is current. */
  release() {
    transaction(() => { this.holding = false; this.adopt = null; });
  }

  /** The reader acted on the list: show changes for `ACTION_WINDOW_MS`, then hold again if still in it. */
  mark_action() {
    clearTimeout(gad_of(this).action_timer);
    transaction(() => { this.acting = true; this.adopt = null; });
    gad_of(this).action_timer = setTimeout(() => {
      gad_of(this).action_timer = undefined;
      transaction(() => {
        this.acting = false;
        if (this.holding) this.adopt = adopt_when_shown(this.collection);
      });
    }, ACTION_WINDOW_MS);
  }

  /** Stop the action window's timer. */
  dispose() {
    clearTimeout(gad_of(this).action_timer);
    gad_of(this).action_timer = undefined;
  }
}

// Capture the rows already shown or, during loading, memoize the first rows
// drawn. The memo belongs to this hold and does not write an observable in a draw.
/** @param {Members} collection */
function adopt_when_shown(collection) {
  // A list still loading has at most its `new` rows, which are no snapshot to keep.
  const loading = withoutRecording(() => collection instanceof Collection && collection.members === undefined);
  const shown = loading ? undefined : withoutRecording(() => collection.membership());
  let adopted = shown === undefined ? undefined : adopted_refs(shown.rows);
  return (/** @type {readonly Row[]|undefined} */ rows = undefined) => {
    if (rows !== undefined) adopted ??= adopted_refs(rows);
    return adopted;
  };
}

/** @param {readonly Row[]} rows */
function adopted_refs(rows) {
  return Object.freeze(rows.map(({ id, kind, key, tag }) => {
    return Object.freeze(/** @type {AdoptedRef} */ (tag === 'removed' ? { id, kind, key, removed: true } : { id, kind, key }));
  }));
}

// The members the source lists: a gone list keeps its old members but lists none.
/** @param {Collection} collection */
function listed_members(collection) {
  return collection.gone ? undefined : collection.members;
}

/** @param {Collection} collection */
function membership_baseline(collection) {
  return collection.old_members ?? gad_of(collection).initial_members;
}

// A collection's rows before a viewer's hold, as identity rows: the accepted
// and current lists merged while unacknowledged, then the reader's own additions.
// A removed member the reader adds again has the one row, tagged new.
/** @param {Collection} collection */
function member_rows(collection) {
  const members = /** @type {readonly Ref[]} */ (collection.members);
  const accepted = membership_baseline(collection);
  const current = new Set(members.map(id_of));
  let rows;
  if (collection.acknowledged || accepted === undefined) rows = members.map((ref) => identity_row(ref, 'current'));
  else rows = merged_rows({ accepted, members, current });
  return with_new(rows, collection.new_members, listed_members(collection) === undefined ? new Set() : current);
}

// The accepted and current lists merged, each ref tagged removed, current or
// added. `current` has the ids of `members`.
/** @param {{accepted: readonly Ref[], members: readonly Ref[], current: Pick<Set<string>, 'has'>}} lists */
function merged_rows({ accepted, members, current }) {
  const accepted_ids = new Set(accepted.map(id_of));
  return merge_in_place({ accepted, current: members }).map((ref) => {
    const id = id_of(ref);
    return identity_row(ref, !current.has(id) ? 'removed' : accepted_ids.has(id) ? 'current' : 'added');
  });
}

// `rows` and after them a row tagged new for each of `added` that `current`
// lacks, in place of the removed row such a ref had.
/**
 * @param {readonly Row[]} rows
 * @param {Iterable<Ref>} added
 * @param {Pick<Set<string>, 'has'>} current
 */
function with_new(rows, added, current) {
  const fresh = /** @type {Map<string, Row>} */ (new Map());
  for (const ref of added) {
    const id = id_of(ref);
    if (!current.has(id)) fresh.set(id, identity_row(ref, 'new'));
  }
  return [...rows.filter((r) => !fresh.has(r.id)), ...fresh.values()];
}

// Preserve the viewer's adopted positions. Both a missing row and an accepted-only
// row that left during the hold are held removals. Compare only current rows for moves.
/**
 * @param {readonly Row[]} rows
 * @param {readonly AdoptedRef[]|null|undefined} adopted
 * @param {(ref: AdoptedRef) => Row} removed_row
 */
function held_rows(rows, adopted, removed_row) {
  if (!adopted) return Object.freeze({ rows: Object.freeze(rows), held: 0 });
  const by_id = new Map(rows.map((r) => [r.id, r]));
  let held = 0;
  const kept = adopted.map((ref) => {
    const r = by_id.get(ref.id);
    if (r !== undefined) {
      by_id.delete(ref.id);
      if (r.tag !== 'removed' || ref.removed) return r;
      held++;
      return Object.freeze({ ...r, held: true });
    }
    held++;
    return removed_row(ref);
  });
  held += by_id.size;
  const present = kept.filter((r) => r.tag !== 'removed');
  const base = rows.filter((r) => r.tag !== 'removed' && !by_id.has(r.id));
  held += present.filter((r, i) => r.id !== base[i]?.id).length;
  return Object.freeze({ rows: Object.freeze(kept), held });
}

/**
 * @param {Collection} range
 * @param {Set<string>} ids
 */
function apply_held(range, ids) {
  const store = range.store;
  const was = gad_of(range).held_ids ?? new Set();
  const reason = (/** @type {string} */ of) => ({ why: `it was removed from ${of}`, of });
  for (const id of was) {
    if (ids.has(id)) continue;
    const doc = store.docs.get(id);
    const claims = doc && gad_of(doc).holding;
    claims?.delete(range.id);
    if (!doc || withoutRecording(() => doc.held?.of) !== range.id) continue;
    const next = claims?.values().next().value;
    store.set_facts(doc, { held: next ? reason(next) : null });
  }
  for (const id of ids) {
    if (was.has(id)) continue;
    // A member nothing has read yet is made here, so it is held when first read.
    // A member of a kind this store lacks can have no doc.
    const at = id.indexOf('#');
    const kind = id.slice(0, at);
    if (!store.kinds.has(kind)) continue;
    const doc = store.peek(kind, id.slice(at + 1));
    (gad_of(doc).holding ??= new Set()).add(range.id);
    store.set_facts(doc, { held: reason(range.id) });
  }
  gad_of(range).held_ids = ids;
}

/** @param {Collection} changed */
function refresh_range_holds(changed) {
  const ranges = new Set([changed]);
  for (const view of gad_of(changed).view_sets ?? []) for (const range of view) ranges.add(range);
  for (const range of ranges) reconcile_held(range);
}

/** @param {Collection} range */
function reconcile_held(range) {
  const removed = gad_of(range).removed;
  if (!removed) return;
  const views = gad_of(range).view_sets;
  if (!removed.size || (!views?.size && !range.new_members.length)) { apply_held(range, removed); return; }
  const absent = new Set(removed);
  for (const ref of range.new_members) absent.delete(id_of(ref));
  for (const view of views ?? []) {
    for (const neighbour of view) {
      if (neighbour === range) continue;
      // A gone neighbour lists nothing from the source, but the view still draws its additions.
      const listed = listed_members(neighbour) ?? NONE;
      for (const ref of [...listed, ...neighbour.new_members]) absent.delete(id_of(ref));
    }
  }
  apply_held(range, absent);
}

// Select each identity's first position across the ordered ranges, independently
// in the current and accepted lists. A member crossing their boundary is one row.
/** @param {readonly RangeFacts[]} ranges */
function range_rows(ranges) {
  const current = /** @type {Map<string, Ref>} */ (new Map());
  const accepted = /** @type {Map<string, Ref>} */ (new Map());
  const added = /** @type {Map<string, Ref>} */ (new Map());
  let loaded = ranges.length === 0;
  for (const range of ranges) {
    // A gone range has answered: it is loaded and lists nothing from the source.
    if (range.gone) loaded = true;
    // An addition shows also before its range has loaded or once it is gone, as `reconcile_held` counts it.
    for (const ref of range.new_members) added.set(id_of(ref), ref);
    const members = range.members;
    if (members === undefined) continue;
    loaded = true;
    for (const ref of members) current.set(id_of(ref), ref);
    for (const ref of range.acknowledged ? members : range.baseline ?? members) accepted.set(id_of(ref), ref);
  }
  if (!loaded && added.size === 0) return undefined;
  const rows = merged_rows({ accepted: [...accepted.values()], members: [...current.values()], current });
  return { rows: with_new(rows, added.values(), current), loaded };
}

// `shown`, `{rows, held}`, with each row rebuilt by `shape(row, doc, tag)`: its
// member's doc, and its tag, where a current member is changed or current.
/**
 * @template {object} T
 * @param {Store} store
 * @param {{rows: readonly Row[], held: number}} shown
 * @param {(row: Row, doc: Doc, tag: Tag|'changed') => T} shape
 */
function with_docs(store, shown, shape) {
  const rows = shown.rows.map((r) => {
    const doc = store.doc(r.kind, r.key);
    return Object.freeze(shape(r, doc, r.tag === 'current' ? member_tag(doc) : r.tag));
  });
  return Object.freeze({ rows: Object.freeze(rows), held: shown.held });
}

/**
 * @param {Ref} ref
 * @param {Tag} tag
 * @param {boolean} [held]
 */
function identity_row({ kind, key }, tag, held = false) {
  return Object.freeze({ id: id_of({ kind, key }), kind, key, tag, held });
}

// Each projection shares the range's frozen membership arrays by reference.
/**
 * @param {Collection} range
 * @returns {RangeFacts}
 */
function range_facts(range) {
  return {
    gone: range.gone,
    members: listed_members(range),
    baseline: membership_baseline(range),
    acknowledged: range.acknowledged,
    new_members: range.new_members,
    has_more: range.gone ? undefined : range.data?.has_more,
  };
}

/** @param {Collection} range */
function project_range(range) {
  const record = gad_of(range);
  return (record.projection ??= observable(range_facts(range)));
}

/**
 * Read the requested range keys of one collection kind, in order. Each range has
 * its own ordinary subscription, version and cache entry. Available ranges draw
 * immediately. The final range's data.has_more supplies the continuation signal.
 * A membership-only view returns identity rows: read store.doc(kind, key).data
 * to subscribe a particular member. Dispose the view when its reader leaves.
 * @param {Store} store
 * @param {string|typeof Collection} kind
 * @param {readonly string[]} rangeKeys
 * @param {{push_members?: boolean}} [options]
 */
export function collection_view(store, kind, rangeKeys, { push_members = true } = {}) {
  if (!Array.isArray(rangeKeys)) throw new TypeError('a collection view needs an array of range keys');
  const Kind = store.kind_of(kind);
  if (!(Kind.prototype instanceof Collection) && Kind !== Collection) throw new TypeError('a collection view needs a collection kind');
  const ranges = withoutRecording(() => [...new Set(rangeKeys)].map((key) => store.peek(Kind, key)));
  const releases = [];
  try {
    for (const range of ranges) releases.push(withoutRecording(() => store.watch_collection(range, { push_members })));
  } catch (error) {
    // The watch error is the one to report, over any a release throws.
    release_all(releases);
    throw error;
  }
  for (const range of ranges) {
    (gad_of(range).view_sets ??= new Set()).add(ranges);
  }
  withoutRecording(() => transaction(() => { for (const range of ranges) reconcile_held(range); }));
  const facts = withoutRecording(() => ranges.map(project_range));
  const viewer = observable(new Viewer({ membership() {
    const shown = range_rows(facts);
    return shown?.loaded ? { rows: shown.rows } : undefined;
  } }));
  let disposed = false;
  return {
    get has_more() { return facts.at(-1)?.has_more; },
    combined() {
      const ranged = range_rows(facts);
      if (ranged === undefined) return undefined;
      const { rows, loaded } = ranged;
      const shown = held_rows(rows, loaded ? viewer.adopt?.(rows) : null, (ref) => identity_row(ref, 'removed', true));
      if (!push_members) return shown;
      return with_docs(store, shown, (r, doc, tag) => {
        hold(doc);
        return { ...r, doc, tag };
      });
    },
    acknowledge() { transaction(() => { for (const range of ranges) range.acknowledge(); }); },
    hold() { viewer.hold(); },
    release() { viewer.release(); },
    mark_action() { viewer.mark_action(); },
    dispose() {
      if (disposed) return;
      disposed = true;
      viewer.dispose();
      for (const range of ranges) {
        const record = gad_of(range);
        record.view_sets.delete(ranges);
        if (!record.view_sets.size) {
          record.view_sets = undefined;
          record.projection = undefined;
        }
      }
      transaction(() => { for (const range of ranges) reconcile_held(range); });
      const failed = release_all(releases);
      if (failed) throw failed.error;
    },
  };
}

// Call every release, also after one throws, so no range stays held: `disposed`
// and `active` leave no second try. Returns the first failure, or `undefined`.
/** @param {readonly (() => void)[]} releases */
function release_all(releases) {
  let failed = /** @type {{error: unknown}|undefined} */ (undefined);
  for (const release of releases) {
    try {
      release();
    } catch (error) {
      failed ??= { error };
    }
  }
  return failed;
}

// The refs of `accepted` that `current` no longer lists.
/** @param {{accepted: readonly Ref[], current: readonly Ref[]}} lists */
function removed_from({ accepted, current }) {
  const ids = new Set(current.map(id_of));
  return accepted.filter((m) => !ids.has(id_of(m)));
}

// `current` in order, with each ref only `accepted` lists kept after the
// member that preceded it there (or first, when none did).
/** @param {{accepted: readonly Ref[], current: readonly Ref[]}} lists */
function merge_in_place({ accepted, current }) {
  const ids = new Set(current.map(id_of));
  const after = /** @type {Map<string|null, Ref[]>} */ (new Map());
  let anchor = null;
  for (const ref of accepted) {
    const id = id_of(ref);
    if (ids.has(id)) { anchor = id; continue; }
    if (!after.has(anchor)) after.set(anchor, []);
    /** @type {Ref[]} */ (after.get(anchor)).push(ref);
  }
  const out = [...(after.get(null) ?? [])];
  for (const ref of current) {
    out.push(ref);
    out.push(...(after.get(id_of(ref)) ?? []));
  }
  return out;
}
