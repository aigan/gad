// The collection: a doc whose membership is an ordered list of pointers to
// other docs, and the reader's view of it. `combined(viewer)` gives a row for
// every member, tagged added, changed, removed or current from the list the tab
// accepted and the members' own versions; a member whose data has not arrived
// is a row whose doc says it is loading. The reader's own addition is a row of
// the new list, tagged new, until the source's membership lists it. A viewer's
// pointer hold keeps rows where they were while the reader is in the list. Design: gux-test's finding
// *A simplified Gad good enough for the nexus* § 3.5, as the landed wire
// carries it (protocol/wire.md, `members`); concept docs/concepts/collection.md.
//
// @tt-about collection
import { world } from './engine.mjs';
import { ACTION_DEADLINE_MS, Doc, gad_error, reserve_names } from './doc.mjs';

const { observable, transaction, withoutRecording } = world;

/** How long after a reader's own action its changes show while it holds the list (StableTable's window). */
export const ACTION_WINDOW_MS = 1000;

const id_of = (ref) => `${ref.kind}#${ref.key}`;
// A reader holds a doc by reading its `doc_db`: the store releases a doc nothing reads it from.
const hold = (doc) => doc.doc_db;

// Per collection, the ids of the docs on which it wrote `held`; per viewer, its
// action-window timer. Plain, so no reader depends on them.
const held_by = new WeakMap();
const timers = new WeakMap();
// Per collection, the additions that wait for the source's membership: row id to `{timer}`.
const adding = new WeakMap();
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
    let pending = adding.get(this);
    if (!pending) adding.set(this, pending = new Map());
    clearTimeout(pending.get(id)?.timer);
    const entry = { timer: null };
    const listed = withoutRecording(() => this.members?.some((m) => id_of(m) === id) ?? false);
    if (listed) pending.delete(id);
    else {
      pending.set(id, entry);
      transaction(() => { this.new_members = Object.freeze([...this.new_members.filter((m) => id_of(m) !== id), ref]); });
    }
    const drop = (error) => {
      if (pending.get(id) !== entry) return;
      pending.delete(id);
      transaction(() => {
        this.new_members = Object.freeze(this.new_members.filter((m) => id_of(m) !== id));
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
    const pending = adding.get(this);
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
      return;
    }
    if (was_acknowledged) this.old_members = before;
    this.members = next;
    const accepted = was_acknowledged ? before : this.old_members ?? before;
    const shown_removed = surprise || !was_acknowledged ? removed_from(accepted, next) : [];
    this.write_held(new Set(shown_removed.map(id_of)));
  }

  /** Accept the latest list and members' versions here: removed rows leave, added rows show. */
  acknowledge() {
    super.acknowledge();
    this.write_held(new Set());
  }

  // Write `held` on exactly the docs in `ids`, clearing it where this collection wrote it before.
  write_held(ids) {
    const store = this.store;
    const was = held_by.get(this) ?? new Set();
    const why = `it was removed from ${this.id}`;
    for (const id of was) {
      if (ids.has(id)) continue;
      const doc = store.docs.get(id);
      if (doc && withoutRecording(() => doc.held?.of) === this.id) store.set_facts(doc, { held: null });
    }
    for (const id of ids) {
      if (was.has(id)) continue;
      const doc = store.docs.get(id);
      if (doc) store.set_facts(doc, { held: { why, of: this.id } });
    }
    held_by.set(this, ids);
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
   * The rows to draw, `{rows, held}`, or `undefined` before the membership
   * arrives. There is a row for every member, `{id, doc, tag, held}`, tag
   * `added`, `changed`, `removed` or `current`, and after them a row tagged
   * `new` for each of the reader's own additions the source's membership does
   * not list yet; a member without data is a row
   * too, and `row.doc.state` says whether it is loading or missing. Its reader
   * holds the list and every member. While the collection is unacknowledged,
   * the list it accepted and the current one merge: a member only in the
   * current one is `added`, one only in the accepted one `removed`, kept after
   * the member that preceded it. While `viewer` holds, the rows it adopted keep
   * their order, rows that arrived are left out and rows that left stay with
   * `held` true; `held` counts both, and reordered rows, for the reserved slot.
   */
  combined(viewer) {
    hold(this);
    const members = this.members;
    if (members === undefined) return undefined;
    const store = this.store;
    const docs = new Map();
    for (const m of members) docs.set(id_of(m), store.doc(m.kind, m.key));
    for (const doc of docs.values()) hold(doc);
    const tag_of = (doc) => (!doc.acknowledged && doc.doc_old !== undefined && doc.doc_old !== doc.doc_db ? 'changed' : 'current');
    const row = (id, doc, tag, held = false) => Object.freeze({ id, doc, tag, held });
    let rows;
    const accepted = this.old_members;
    if (this.acknowledged || accepted === undefined) {
      rows = members.map((m) => { const doc = docs.get(id_of(m)); return row(id_of(m), doc, tag_of(doc)); });
    } else {
      const old_ids = new Set(accepted.map(id_of));
      rows = [];
      for (const ref of merge_in_place(accepted, members)) {
        const id = id_of(ref);
        if (docs.has(id)) {
          const doc = docs.get(id);
          rows.push(row(id, doc, old_ids.has(id) ? tag_of(doc) : 'added'));
        } else rows.push(row(id, store.doc(ref.kind, ref.key), 'removed'));
      }
    }
    for (const ref of this.new_members) {
      const id = id_of(ref);
      if (docs.has(id)) continue;
      const doc = store.doc(ref.kind, ref.key);
      hold(doc);
      rows.push(row(id, doc, 'new'));
    }
    let held = 0;
    const adopted = viewer?.adopted;
    if (adopted) {
      const by_id = new Map(rows.map((r) => [r.id, r]));
      const order = rows.map((r) => r.id);
      const kept = [];
      for (const ref of adopted) {
        const r = by_id.get(ref.id);
        if (r !== undefined) { kept.push(r); by_id.delete(ref.id); continue; }
        kept.push(row(ref.id, store.doc(ref.kind, ref.key), 'removed', true));
        held++;
      }
      held += by_id.size;
      const present = kept.filter((r) => !r.held).map((r) => r.id);
      const base = order.filter((id) => !by_id.has(id));
      held += present.filter((id, i) => id !== base[i]).length;
      rows = kept;
    }
    return Object.freeze({ rows: Object.freeze(rows), held });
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
    /** The rows adopted, `[{id, kind, key}]`, while holding outside an action window; else `null`. */
    this.adopted = null;
  }

  /** The pointer or focus entered the list: keep its rows as they are now. */
  hold() {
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
    clearTimeout(timers.get(this));
    transaction(() => { this.acting = true; this.adopted = null; });
    timers.set(this, setTimeout(() => {
      timers.delete(this);
      transaction(() => {
        this.acting = false;
        if (this.holding) this.adopted = snapshot(this.collection);
      });
    }, ACTION_WINDOW_MS));
  }

  /** Stop the action window's timer. */
  dispose() {
    clearTimeout(timers.get(this));
    timers.delete(this);
  }
}

// The rows shown now, as refs, read without recording: what a hold adopts.
function snapshot(collection) {
  const shown = withoutRecording(() => collection.combined());
  if (shown === undefined) return null;
  return Object.freeze(shown.rows.map((r) => Object.freeze({ id: r.id, kind: r.doc.kind, key: r.doc.key })));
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
