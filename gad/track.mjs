// Drawing: `track(host, draw)` redraws a host when what `draw()` read changes.
// One shared microtask flush draws the queued hosts, each on its own, so one
// failing host neither wedges the flush nor leaves its siblings undrawn. The
// renderer is whatever `draw()` calls; track has none, and no property system.
// guide/stack.html shows where track sits among Gad's parts, and
// guide/01-doc-and-draw.html shows it running.
//
// @tt-about track
import { world, with_recording, observed_by, guard_writes, invalidation_of } from './engine.mjs';
import { Doc, label_read, name_of, prepared_cause } from './doc.mjs';
import { checks_pending } from './store.mjs';
import { traced, within } from './trace.mjs';

/** @typedef {import('./trace.mjs').Cause} Cause */
/** @typedef {{from: string, field: string}} Origin The doc written and the key that woke a host. */
/** @typedef {{dispose: () => void, invalidatedByObject?: object, invalidatedByKey?: PropertyKey}} Recorder An engine recorder. */
/** @typedef {{frame: number, timeout?: undefined} | {timeout: ReturnType<typeof setTimeout>, frame?: undefined}} Timer */
/**
 * What `track` uses of a host, all of it optional.
 * @typedef {{localName?: string, getAttribute?: (name: string) => string | null,
 *   setAttribute?: (name: string, value: string) => void, removeAttribute?: (name: string) => void}} HostLike
 */
/** @typedef {HostLike & Required<Pick<HostLike, 'setAttribute' | 'removeAttribute'>>} AttributeHost */
/** @typedef {(this: HostLike, host: HostLike) => void} Draw */

/** Thrown by a draw that lacks data: what was drawn stays, and nothing is reported. */
export const WAIT = Object.freeze({ toString: () => 'WAIT' });

/** How many reasons a host keeps, newest last. */
export const REASONS_KEPT = 16;

// The `data-gad-state` ladder: a host shows the highest rung any doc it drew holds. From
// lowest to highest the rungs are locked, flux, stale (held data its source does not keep
// current, `doc.shown_stale`), updating, initiating (a doc with no data yet, from the first
// draw), loading (the same doc once the one delay has passed) and error. `initiating` and
// `loading` are one absence of data before and after the delay, so they rank above every rung
// about data a doc holds.
/** @typedef {keyof typeof RUNGS} Rung */
const RUNGS = Object.freeze({ locked: 1, flux: 2, stale: 3, updating: 4, initiating: 5, loading: 6, error: 7 });
const RUNG_OF_STATE = Object.freeze({
  missing: 'error', unavailable: 'error', loading: 'loading', initiating: 'initiating',
  updating: 'updating', deleting: 'updating', flux: 'flux', locked: 'locked',
});

/**
 * A tracked host; `track` says what its public members hold. `state` is `''` on no rung.
 * @typedef {object} Handle
 * @property {HostLike} host
 * @property {Draw} draw
 * @property {number | 'frame'} pace
 * @property {string} name
 * @property {boolean} connected
 * @property {number} draws
 * @property {unknown} error
 * @property {boolean} waiting
 * @property {Rung | ''} state
 * @property {Cause | null} pending_cause
 * @property {Cause | null} run_cause
 * @property {string[]} reasons
 * @property {Cause[]} causes
 * @property {Recorder | null} recorder
 * @property {Map<Doc, {recorder: Recorder, rungs: Rung[]}>} watches
 * @property {Set<Doc>} dirty
 * @property {Partial<Record<Rung, number>>} counts
 * @property {number} last_draw
 * @property {Timer | null} timer
 * @property {() => Handle} connect
 * @property {() => void} disconnect
 * @property {(reason?: string) => void} request_update
 */
/** @typedef {(error: unknown, handle: Handle | null) => void} Reporter */

/** @type {{diagnostics: boolean, report: Reporter}} */
const options = { diagnostics: false, report: (error) => console.error(error) };

/** @type {Set<Handle>} */
const queued = new Set();          // handles to redraw in the next flush
/** @type {Set<Handle>} */
const restate = new Set();         // handles whose data-gad-state to recompute
let scheduled = false;
let paced = 0;                     // pace timers running
/** @type {WeakSet<Recorder>} */
const drawing = new WeakSet();     // the draws' own recorders, for the guard
/** @type {Handle | null} */
let current = null;                // the handle drawing now, for row()

/**
 * Set `development` (a write to an observable from a draw throws),
 * `diagnostics` (every handle records `causes`) and `report(error, handle)`,
 * which hears every draw error and row error.
 *
 * @param {{development?: boolean, diagnostics?: boolean, report?: Reporter}} [settings]
 */
export function configure({ development, diagnostics, report } = {}) {
  if (report !== undefined) options.report = report;
  if (diagnostics !== undefined) options.diagnostics = diagnostics;
  if (development !== undefined) guard_writes(development ? refuse_draw_writes : null);
}

/**
 * @param {{proxy: object}} handler
 * @param {PropertyKey} key
 */
function refuse_draw_writes(handler, key) {
  if (!drawing.has(world.state.context)) return true;
  throw new Error(`a draw wrote ${label_read({ object: handler.proxy, key })}: draws are free of side effects`);
}

/**
 * Draw `host` with `draw.call(host, host)` now, and again after anything it
 * read changes. `pace` is a number of ms to throttle redraws to, or `'frame'`
 * for once per display refresh. A host that has nothing to do while nobody sees
 * it returns early: `if (!this.active) return;` first in the draw, `active`
 * being whatever condition the page writes. That draw read only the condition,
 * so only the condition runs it again; what it drew before stays, and it
 * unsubscribes nothing itself. A host inside it has a draw of its own, and so
 * needs the check too. Returns the host's handle: `connect()`, `disconnect()`,
 * `request_update(reason)`, `draws`, `error`, `state` (its `data-gad-state`, or
 * `''`), `waiting`, `reasons` and `causes`. With `diagnostics` configured,
 * `causes` holds for each newest reason `{reason, draw}`, `draw` being the
 * number of the draw it leads to, and for a `change` also `{from, field}`: the doc written (`kind#key`, or
 * `'(observable)'`) and the engine's name of the key. It names the first write
 * that woke the host; later ones before the draw are not recorded.
 * While a draw runs, `error` is null and `waiting` false: they describe that
 * attempt, and after it how it finished. A WAIT keeps the error of what stays
 * drawn.
 * `name` labels the host; when it is absent or empty, the host's `localName` is
 * used, then its constructor name, then `'host'`.
 *
 * @template {object} H
 * @param {H} host
 * @param {(this: H, host: H) => void} draw
 * @param {{pace?: number | 'frame', name?: string}} [settings]
 * @returns {Handle}
 */
export function track(host, draw, { pace = 0, name } = {}) {
  const element = /** @type {HostLike} */ (host);
  /** @type {Handle} */
  const handle = {
    host: element, draw: /** @type {Draw} */ (draw), pace,
    name: name || element.localName || element.constructor?.name || 'host',
    connected: false, draws: 0, error: null, waiting: false, state: '',
    pending_cause: null, run_cause: null, // for a traced store: of the next draw and of the last
    reasons: [], causes: [], recorder: null, watches: new Map(), dirty: new Set(), counts: {},
    last_draw: -Infinity, timer: null,
    connect() {
      if (handle.connected) return handle;
      handle.connected = true;
      note(handle, 'connect');
      redraw_now(handle);
      return handle;
    },
    disconnect() {
      if (!handle.connected) return;
      handle.connected = false;
      stop(handle);
    },
    request_update(reason = 'request') {
      note(handle, reason);
      if (handle.connected) queue(handle);
    },
  };
  return handle.connect();
}

/** @param {Handle} handle */
function stop(handle) {
  queued.delete(handle);
  restate.delete(handle);
  if (handle.timer !== null) clear_pace(handle);
  handle.recorder?.dispose();
  handle.recorder = null;
  handle.pending_cause = null;
  unwatch_all(handle);
}

/** The values given, or WAIT when any is `undefined`: every one is read first, so all are asked for. */
export function need(...values) {
  for (const value of values) if (value === undefined) throw WAIT;
  return values;
}

/**
 * The per-row error boundary: `fn()`, or, when it throws, the error reported
 * and `on_error(error)` drawn in the row's place. WAIT passes through.
 *
 * @template T
 * @template [E=unknown]
 * @param {() => T} fn
 * @param {(error: unknown) => E} [on_error]
 * @returns {T | E}
 */
export function row(fn, on_error = (error) => /** @type {E} */ (error)) {
  try {
    return fn();
  } catch (error) {
    if (error === WAIT) throw error;
    report({ error, handle: current });
    return on_error(error);
  }
}

/** Resolves once no host waits to be drawn and every release and teardown check has run. */
export async function settled() {
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!scheduled && queued.size === 0 && restate.size === 0 && paced === 0 && checks_pending() === 0) return;
  }
}

/**
 * @param {Handle} handle
 * @param {string} reason
 * @param {{detail?: Origin, followed?: Origin}} [origins] `detail` is recorded in
 *   `causes`, `followed` is what a trace follows.
 */
function note(handle, reason, { detail, followed = detail } = {}) {
  keep(handle.reasons, reason);
  const draw = handle.draws + 1;
  if (options.diagnostics) keep(handle.causes, { reason, draw, ...detail });
  if (traced) handle.pending_cause ??= Object.freeze({ reason, draw, ...followed });
}

/**
 * @template T
 * @param {T[]} list
 * @param {T} entry
 */
function keep(list, entry) {
  list.push(entry);
  if (list.length > REASONS_KEPT) list.shift();
}

/** @param {{error: unknown, handle: Handle | null}} failure */
function report({ error, handle }) {
  // Outside the recording: `row` reports from inside a draw, which must not depend on what the reporter reads.
  try { world.withoutRecording(() => options.report(error, handle)); } catch { /* a reporter's own failure stops nothing */ }
}

// A change: the host is drawn in the shared flush, at its pace.
/**
 * @param {Handle} handle
 * @param {Recorder} recorder
 */
function changed(handle, recorder) {
  if (!handle.connected) return;
  const cause = options.diagnostics || traced ? cause_of(recorder) : undefined;
  note(handle, 'change', { detail: cause, followed: traced && cause ? followed_cause(recorder, cause) : cause });
  if (!handle.pace) { queue(handle); return; }
  if (handle.timer !== null) return;
  paced++;
  const run = () => { handle.timer = null; paced--; queue(handle); };
  if (handle.pace === 'frame') {
    const raf = globalThis.requestAnimationFrame;
    handle.timer = raf ? { frame: raf(run) } : { timeout: setTimeout(run, 16) };
  } else {
    handle.timer = { timeout: setTimeout(run, Math.max(0, handle.last_draw + handle.pace - Date.now())) };
  }
}

/**
 * @param {Recorder} recorder
 * @returns {Origin}
 */
function cause_of(recorder) {
  const { object, key } = invalidation_of(recorder);
  return { from: name_of(object), field: String(key) };
}

// The cause a trace follows: a prepared value's change is put down to what woke that value.
/**
 * @param {Recorder} recorder
 * @param {Origin} cause
 * @returns {Origin}
 */
function followed_cause(recorder, cause) {
  if (!cause.field.startsWith('$')) return cause;
  const { object } = invalidation_of(recorder);
  const from = world.withoutRecording(() => prepared_cause(object, cause.field.slice(1))?.from);
  return from === undefined ? cause : { ...cause, from };
}

/** @param {Handle} handle */
function clear_pace(handle) {
  const timer = /** @type {Timer} */ (handle.timer);
  if (timer.frame !== undefined) globalThis.cancelAnimationFrame(timer.frame);
  else clearTimeout(timer.timeout);
  handle.timer = null;
  paced--;
}

/** @param {Handle} handle */
function queue(handle) {
  queued.add(handle);
  schedule();
}

function schedule() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(flush);
}

// One round: each queued host drawn in its own try/catch, errors reported
// after, and another round scheduled when hosts were queued meanwhile.
function flush() {
  /** @type {[unknown, Handle][]} */
  const errors = [];
  try {
    const round = [...queued];
    queued.clear();
    for (const handle of round) {
      restate.delete(handle);
      try { errors.push(...redraw(handle)); } catch (error) { errors.push([error, handle]); }
    }
    const states = [...restate];
    restate.clear();
    for (const handle of states) {
      try { restate_dirty(handle, errors); } catch (error) { errors.push([error, handle]); }
    }
  } finally {
    scheduled = false;
    if (queued.size || restate.size) schedule();
  }
  for (const [error, handle] of errors) report({ error, handle });
}

/** @param {Handle} handle */
function redraw_now(handle) {
  for (const [error, h] of redraw(handle)) report({ error, handle: h });
}

// The host as the reader a traced store follows.
/**
 * @param {Handle} handle
 * @returns {import('./trace.mjs').Frame}
 */
function reader_of(handle) {
  return { path: [handle.name], cause: handle.run_cause, handle };
}

// Draw inside invalidateOnChange with the catch inside the callback: a throw
// that escaped would leave the reads made so far subscribed and the callback
// leaked. Returns the errors to report.
/**
 * @param {Handle} handle
 * @returns {[unknown, Handle][]}
 */
function redraw(handle) {
  if (!handle.connected) return [];
  /** @type {[unknown, Handle][]} */
  const errors = [];
  handle.recorder?.dispose();
  handle.recorder = null;
  // This draw covers what a pace timer waits to draw, and the next interval counts from it.
  if (handle.timer !== null) clear_pace(handle);
  handle.draws++;
  handle.last_draw = Date.now();
  handle.run_cause = handle.pending_cause;
  handle.pending_cause = null;
  const reader = traced ? reader_of(handle) : null;
  const outer = current;
  current = handle;
  try {
    /** @type {Recorder} */
    let own;
    // An attribute callback can connect a host while recording is paused.
    // Both its draw and its state watches need their own reads.
    const drawn = with_recording(() => world.invalidateOnChange(`draw ${handle.name}`, (/** @type {Recorder} */ recorder) => {
      own = recorder;
      drawing.add(recorder);
      // While the draw runs, the handle describes this attempt: no error, not waiting. A WAIT
      // keeps what was drawn, so it keeps the error of the draw that left it.
      const previous = handle.error;
      handle.error = null;
      handle.waiting = false;
      try {
        if (reader) within(reader, () => handle.draw.call(handle.host, handle.host));
        else handle.draw.call(handle.host, handle.host);
        // Set again: a draw nested in this one left its own outcome, and this one finishes last.
        handle.error = null;
        handle.waiting = false;
      } catch (error) {
        handle.waiting = error === WAIT;
        handle.error = error === WAIT ? previous : error;
        if (error !== WAIT) errors.push([error, handle]);
      }
    }, () => changed(handle, own)));
    // A draw that disconnects and reconnects its host has drawn it again inside this one.
    // This draw finished last, so its recorder is the one kept.
    /** @type {Recorder | null} */ (handle.recorder)?.dispose();
    handle.recorder = drawn;
  } finally {
    current = outer;
  }
  if (!handle.connected) { stop(handle); return errors; }
  show_state(handle, errors);
  return errors;
}

// The host's data-gad-state and aria-busy, from the shown state of the docs its
// draw read. Each doc has a watch of its own, a recorder apart from the draw's,
// so a state change sets attributes and draws nothing, and costs that one doc's
// watch however many docs the host shows: a list of members passing the one
// delay one by one never re-reads the whole list. A doc with no data shows
// `initiating` from the first draw, and `loading` once its one delay has passed.
/**
 * @param {Handle} handle
 * @param {[unknown, Handle][]} errors
 */
function show_state(handle, errors) {
  if (!handle.connected) return;
  const docs = new Set(handle.recorder ? observed_by(handle.recorder).filter((o) => o instanceof Doc) : []);
  // A doc the draw reached by a reference it held, not through the store, is read here.
  if (traced) for (const doc of docs) doc.store?.trace?.read(doc, reader_of(handle));
  for (const doc of [...handle.watches.keys()]) if (!docs.has(doc)) unwatch(handle, doc);
  for (const doc of docs) if (!handle.watches.has(doc) || handle.dirty.has(doc)) watch(handle, doc, errors);
  handle.dirty.clear();
  write_state(handle);
}

// After a state change: re-watch only the docs whose state changed.
/**
 * @param {Handle} handle
 * @param {[unknown, Handle][]} errors
 */
function restate_dirty(handle, errors) {
  if (!handle.connected) return;
  for (const doc of handle.dirty) if (handle.watches.has(doc)) watch(handle, doc, errors);
  handle.dirty.clear();
  write_state(handle);
}

// What one doc adds to the ladder, read in a recorder that marks the doc dirty when it changes.
// A failed read is added to `errors`, so that the caller's other docs are still watched.
/**
 * @param {Handle} handle
 * @param {Doc} doc
 * @param {[unknown, Handle][]} errors
 */
function watch(handle, doc, errors) {
  unwatch(handle, doc);
  /** @type {Rung[]} */
  const rungs = [];
  /** @type {unknown} */
  let failed = null;
  // The catch inside the callback, as for a draw: an escaping throw would leak the recorder.
  const recorder = with_recording(() => world.invalidateOnChange(`state ${handle.name}`, () => {
    try {
      const r = /** @type {Partial<Record<string, Rung>>} */ (RUNG_OF_STATE)[doc.shown_state];
      if (r !== undefined) rungs.push(r);
      if (doc.shown_stale) rungs.push('stale');
    } catch (error) { failed = error; }
  }, () => {
    if (!handle.connected || handle.watches.get(doc)?.recorder !== recorder) return;
    handle.dirty.add(doc);
    restate.add(handle);
    schedule();
  }));
  for (const r of rungs) handle.counts[r] = (handle.counts[r] ?? 0) + 1;
  handle.watches.set(doc, { recorder, rungs });
  if (failed !== null) errors.push([failed, handle]);
}

/**
 * @param {Handle} handle
 * @param {Doc} doc
 */
function unwatch(handle, doc) {
  const w = handle.watches.get(doc);
  if (w === undefined) return;
  handle.watches.delete(doc);
  w.recorder.dispose();
  // `watch` counted each of these rungs.
  for (const r of w.rungs) handle.counts[r] = /** @type {number} */ (handle.counts[r]) - 1;
}

/** @param {Handle} handle */
function unwatch_all(handle) {
  for (const { recorder } of handle.watches.values()) recorder.dispose();
  handle.watches.clear();
  handle.dirty.clear();
  handle.counts = {};
}

/** @param {Handle} handle */
function write_state(handle) {
  /** @type {Rung | ''} */
  let rung = handle.error !== null ? 'error' : '';
  if (rung === '') {
    for (const [r, n] of /** @type {[Rung, number][]} */ (Object.entries(handle.counts))) {
      if (n > 0 && (rung === '' || RUNGS[r] > RUNGS[rung])) rung = r;
    }
  }
  handle.state = rung;
  const host = handle.host;
  if (typeof host.setAttribute !== 'function') return;
  // `initiating` alone sets no aria-busy: a stylesheet that shows `[aria-busy="true"]` as busy
  // would then flicker before the one delay. A busy doc beneath it still sets it.
  const busy = rung === 'loading' || rung === 'updating' || (rung === 'initiating' && (handle.counts.updating ?? 0) > 0);
  const element = /** @type {AttributeHost} */ (host);
  set_attribute(element, { name: 'data-gad-state', value: rung || null });
  set_attribute(element, { name: 'aria-busy', value: busy ? 'true' : null });
}

// Written only when it changes: a state step that keeps the rung is no mutation of the host.
/**
 * @param {AttributeHost} host
 * @param {{name: 'data-gad-state' | 'aria-busy', value: string | null}} attribute
 */
function set_attribute(host, { name, value }) {
  // Outside the recording: a host started by a parent's draw must not make the parent depend on
  // what its attribute callbacks read.
  world.withoutRecording(() => {
    if (typeof host.getAttribute === 'function' && host.getAttribute(name) === value) return;
    if (value === null) host.removeAttribute(name); else host.setAttribute(name, value);
  });
}
