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
import { ACTION_DEADLINE_MS, Doc, gad_error, gad_of, reserve_names } from './doc.mjs';

const { observable, transaction, withoutRecording } = world;

/** How long after a reader's own action its changes show while it holds the list. */
export const ACTION_WINDOW_MS = 1000;

const id_of = (ref) => `${ref.kind}#${ref.key}`;
// A reader holds a doc by reading its `doc_db`: the store releases a doc nothing reads it from.
const hold = (doc) => doc.doc_db;
const member_tag = (doc) => !doc.acknowledged && doc.doc_old !== undefined && doc.doc_old !== doc.doc_db ? 'changed' : 'current';

// What a collection keeps that no reader depends on is in Gad's untracked
// record (`gad_of`): per range, `held_ids`, the ids of the docs on which it
// wrote `held`, `removed`, the ids it was asked to hold, `view_sets`, the
// views that read it, since a removal from one range may still be present in
// another range of the same view, and `projection`, its facts for draws; per
// member doc, `holding`, the ids of the ranges that hold it; per collection,
// `adding`, the additions that wait for the source's membership, row id to
// `{timer}`; per viewer, `action_timer`, its action-window timer.
const NONE = Object.freeze([]);

/**
 * The base class of a collection kind: a doc whose `members` the source sends
 * as `[{kind, key}]` in order. They are pointers: a member's data comes as
 * that doc's own change, pushed by the hub or asked for by the tab, in any
 * order with the list, and a member without data is loading.
 */
export class Collection extends Doc {
  static kind = 'collection';

  constructor(key) {
    super(key);
    /** The members in order, `[{kind, key}]` frozen; `undefined` until the source sends them. */
    this.members = undefined;
    /** The members the tab accepted: moved to the replaced list only while acknowledged. */
    this.old_members = undefined;
    /** The reader's own additions the source's membership does not list yet, `[{kind, key}]` frozen. */
    this.new_members = NONE;
  }

  /**
   * Add `member` (a doc or `{kind, key}`) to this list by action `name` on
   * `via`, this list unless another doc runs it. The row shows at once, tagged
   * `new`, and stays until the source's membership lists the member, whatever
   * owner answers the action. A refused action takes the row away, its error on
   * `via`; an answered one the list still does not show after the action's
   * deadline takes it away with a `transient` error on this list. Returns the
   * action's promise.
   */
  add(member, name, params = {}, { via = this, ...options } = {}) {
    const ref = Object.freeze({ kind: member.kind, key: member.key });
    const id = id_of(ref);
    const pending = (gad_of(this).adding ??= new Map());
    clearTimeout(pending.get(id)?.timer);
    const entry = { timer: null };
    const listed = withoutRecording(() => this.members?.some((m) => id_of(m) === id) ?? false);
    if (listed) pending.delete(id);
    else {
      pending.set(id, entry);
      transaction(() => {
        this.new_members = Object.freeze([...this.new_members.filter((m) => id_of(m) !== id), ref]);
        this.update_range_metadata();
      });
    }
    const drop = (error) => {
      if (pending.get(id) !== entry) return;
      pending.delete(id);
      transaction(() => {
        this.new_members = Object.freeze(this.new_members.filter((m) => id_of(m) !== id));
        this.update_range_metadata();
        if (error) this.store.set_facts(this, { error });
      });
    };
    const deadline = options.deadline ?? ACTION_DEADLINE_MS;
    const done = via.action(name, params, options);
    done.then(() => {
      if (pending.get(id) !== entry) return;
      entry.timer = setTimeout(() => drop(gad_error('transient', `addition not seen in ${Math.round(deadline / 1000)} s`, 'action')), deadline);
      entry.timer.unref?.();
    }, () => drop());
    return done;
  }

  // The source's membership lists these: they are stored members now, no longer new.
  confirm_new(next) {
    if (this.new_members.length === 0) return;
    const ids = new Set(next.map(id_of));
    const left = this.new_members.filter((m) => !ids.has(id_of(m)));
    if (left.length === this.new_members.length) return;
    const pending = gad_of(this).adding;
    for (const m of this.new_members) {
      const id = id_of(m);
      if (!ids.has(id)) continue;
      clearTimeout(pending?.get(id)?.timer);
      pending?.delete(id);
    }
    this.new_members = Object.freeze(left);
  }

  /**
   * Store-internal, called by `store.apply` in its transaction: take the new
   * membership, keep the accepted list, and mark the members a surprise
   * removed and the rows still show as `held`.
   */
  apply_members(members, { surprise, was_acknowledged }) {
    const before = this.members;
    const next = Object.freeze((members ?? []).map((m) => Object.freeze({ kind: m.kind, key: m.key })));
    this.confirm_new(next);
    if (before === undefined) {
      this.members = next;
      if (this.doc_db === undefined) this.acknowledged = true;
      if (gad_of(this).view_sets !== undefined) refresh_range_holds(this);
      return;
    }
    if (was_acknowledged) this.old_members = before;
    this.members = next;
    const accepted = was_acknowledged ? before : this.old_members ?? before;
    const shown_removed = surprise || !was_acknowledged ? removed_from(accepted, next) : [];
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
   * Which members there are, `{rows, held}`, or `undefined` before the
   * membership arrives: the rows of `combined(viewer)` without their docs.
   * Each row is `{id, kind, key, tag, held}`, tag `added`, `removed`, `current`
   * or `new`; it is never `changed`, which takes the member's own versions. Its
   * reader holds the list alone and reads no member, so a member's change does
   * not run it again; a change of the membership, of the list's
   * acknowledgement or of `viewer`'s hold does. A reader that draws a member's
   * data reads `store.doc(row.kind, row.key)` itself, which holds that member.
   */
  membership(viewer) {
    hold(this);
    if (this.members === undefined) return undefined;
    return held_rows(member_rows(this), viewer?.adopted, (ref) => identity_row(ref, 'removed', true));
  }

  /**
   * The rows to draw, `{rows, held}`, or `undefined` before the membership
   * arrives. There is a row for every member, `{id, doc, tag, held}`, tag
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
   */
  combined(viewer) {
    const shown = this.membership(viewer);
    if (shown === undefined) return undefined;
    const store = this.store;
    for (const m of this.members) hold(store.doc(m.kind, m.key));
    for (const m of this.new_members) hold(store.doc(m.kind, m.key));
    const rows = shown.rows.map((r) => {
      const doc = store.doc(r.kind, r.key);
      return Object.freeze({ id: r.id, doc, tag: r.tag === 'current' ? member_tag(doc) : r.tag, held: r.held });
    });
    return Object.freeze({ rows: Object.freeze(rows), held: shown.held });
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
  constructor(collection) {
    this.collection = collection;
    this.holding = false;
    this.acting = false;
    /** The adopted refs, with `removed: true` when already removed on entry, or null outside a hold. */
    this.adopted = null;
  }

  /** The pointer or focus entered the list: keep its rows as they are now. */
  hold() {
    if (this.holding && this.adopted !== null) return;
    transaction(() => {
      this.holding = true;
      if (!this.acting) this.adopted = snapshot(this.collection);
    });
  }

  /** The pointer and focus left the list: show what is current. */
  release() {
    transaction(() => { this.holding = false; this.adopted = null; });
  }

  /** The reader acted on the list: show changes for `ACTION_WINDOW_MS`, then hold again if still in it. */
  mark_action() {
    clearTimeout(gad_of(this).action_timer);
    transaction(() => { this.acting = true; this.adopted = null; });
    gad_of(this).action_timer = setTimeout(() => {
      gad_of(this).action_timer = undefined;
      transaction(() => {
        this.acting = false;
        if (this.holding) this.adopted = snapshot(this.collection);
      });
    }, ACTION_WINDOW_MS);
  }

  /** Stop the action window's timer. */
  dispose() {
    clearTimeout(gad_of(this).action_timer);
    gad_of(this).action_timer = undefined;
  }
}

// The rows shown now, as refs, read without recording: what a hold adopts.
function snapshot(collection) {
  const shown = withoutRecording(() => collection.membership());
  if (shown === undefined) return null;
  return Object.freeze(shown.rows.map(({ id, kind, key, tag }) => {
    const ref = { id, kind, key };
    if (tag === 'removed') ref.removed = true;
    return Object.freeze(ref);
  }));
}

// A collection's rows before a viewer's hold, as identity rows: the accepted
// and current lists merged while unacknowledged, then the reader's own additions.
function member_rows(collection) {
  const { members, old_members: accepted } = collection;
  const current = new Set(members.map(id_of));
  let rows;
  if (collection.acknowledged || accepted === undefined) rows = members.map((ref) => identity_row(ref, 'current'));
  else {
    const old_ids = new Set(accepted.map(id_of));
    rows = merge_in_place(accepted, members).map((ref) => {
      const id = id_of(ref);
      return identity_row(ref, !current.has(id) ? 'removed' : old_ids.has(id) ? 'current' : 'added');
    });
  }
  for (const ref of collection.new_members) if (!current.has(id_of(ref))) rows.push(identity_row(ref, 'new'));
  return rows;
}

// Preserve the viewer's adopted positions. Both a missing row and an accepted-only
// row that left during the hold are held removals. Compare only current rows for moves.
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

function apply_held(range, ids) {
  const store = range.store;
  const was = gad_of(range).held_ids ?? new Set();
  const reason = (of) => ({ why: `it was removed from ${of}`, of });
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
    const doc = store.docs.get(id);
    if (!doc) continue;
    (gad_of(doc).holding ??= new Set()).add(range.id);
    store.set_facts(doc, { held: reason(range.id) });
  }
  gad_of(range).held_ids = ids;
}

function refresh_range_holds(changed) {
  const ranges = new Set([changed]);
  for (const view of gad_of(changed).view_sets ?? []) for (const range of view) ranges.add(range);
  for (const range of ranges) reconcile_held(range);
}

function reconcile_held(range) {
  const removed = gad_of(range).removed;
  if (!removed) return;
  const views = gad_of(range).view_sets;
  if (!views?.size || !removed.size) { apply_held(range, removed); return; }
  const absent = new Set(removed);
  for (const view of views) {
    for (const neighbour of view) {
      if (neighbour !== range && !neighbour.gone) for (const ref of neighbour.members ?? []) absent.delete(id_of(ref));
    }
  }
  apply_held(range, absent);
}

// Select each identity's first position across the ordered ranges, independently
// in the current and accepted lists. A member crossing their boundary is one row.
function range_rows(ranges) {
  const current = new Map(), accepted = new Map(), added = new Map();
  let loaded = ranges.length === 0;
  for (const range of ranges) {
    const members = range.members;
    if (members === undefined) continue;
    loaded = true;
    for (const ref of members) current.set(id_of(ref), ref);
    for (const ref of range.acknowledged ? members : range.old_members ?? members) accepted.set(id_of(ref), ref);
    for (const ref of range.new_members) added.set(id_of(ref), ref);
  }
  if (!loaded) return undefined;
  const rows = merge_in_place([...accepted.values()], [...current.values()]).map((ref) => {
    const id = id_of(ref);
    const tag = !current.has(id) ? 'removed' : accepted.has(id) ? 'current' : 'added';
    return identity_row(ref, tag);
  });
  for (const [id, ref] of added) if (!current.has(id) && !accepted.has(id)) rows.push(identity_row(ref, 'new'));
  return rows;
}

function identity_row({ kind, key }, tag, held = false) {
  return Object.freeze({ id: `${kind}#${key}`, kind, key, tag, held });
}

// Each projection shares the range's frozen membership arrays by reference.
function range_facts(range) {
  return {
    gone: range.gone,
    members: range.gone ? undefined : range.members,
    old_members: range.old_members,
    acknowledged: range.acknowledged,
    new_members: range.new_members,
    has_more: range.gone ? undefined : range.data?.has_more,
  };
}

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
    for (const release of releases) release();
    throw error;
  }
  for (const range of ranges) {
    (gad_of(range).view_sets ??= new Set()).add(ranges);
  }
  withoutRecording(() => transaction(() => { for (const range of ranges) reconcile_held(range); }));
  const facts = withoutRecording(() => ranges.map(project_range));
  const viewer = observable(new Viewer({ membership() {
    const rows = range_rows(facts);
    return rows === undefined ? undefined : { rows };
  } }));
  let disposed = false;
  return {
    get has_more() { return facts.at(-1)?.has_more; },
    combined() {
      const rows = range_rows(facts);
      if (rows === undefined) return undefined;
      const shown = held_rows(rows, viewer.adopted, (ref) => identity_row(ref, 'removed', true));
      if (!push_members) return shown;
      const with_docs = shown.rows.map((r) => {
        const doc = store.doc(r.kind, r.key);
        hold(doc);
        return Object.freeze({ ...r, doc, tag: r.tag === 'current' ? member_tag(doc) : r.tag });
      });
      return Object.freeze({ rows: Object.freeze(with_docs), held: shown.held });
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
      for (const release of releases) release();
    },
  };
}

// The refs of `accepted` that `current` no longer lists.
function removed_from(accepted, current) {
  const ids = new Set(current.map(id_of));
  return accepted.filter((m) => !ids.has(id_of(m)));
}

// `current` in order, with each ref only `accepted` lists kept after the
// member that preceded it there (or first, when none did).
function merge_in_place(accepted, current) {
  const ids = new Set(current.map(id_of));
  const after = new Map();
  let anchor = null;
  for (const ref of accepted) {
    const id = id_of(ref);
    if (ids.has(id)) { anchor = id; continue; }
    if (!after.has(anchor)) after.set(anchor, []);
    after.get(anchor).push(ref);
  }
  const out = [...(after.get(null) ?? [])];
  for (const ref of current) {
    out.push(ref);
    out.push(...(after.get(id_of(ref)) ?? []));
  }
  return out;
}
