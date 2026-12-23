// Drawing: `track(host, draw)` redraws a host when what `draw()` read changes.
// One shared microtask flush draws the queued hosts, each on its own, so one
// failing host neither wedges the flush nor leaves its siblings undrawn. The
// renderer is whatever `draw()` calls; track has none, and no property system.
// guide/stack.html shows where track sits among Gad's parts, and
// guide/01-doc-and-draw.html shows it running.
//
// @tt-about track
import { world, observed_by, guard_writes, invalidation_of } from './engine.mjs';
import { Doc, checks_pending, prepared_cause } from './doc.mjs';
import { traced, within } from './trace.mjs';
export { active } from './request.mjs';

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
const RUNGS = Object.freeze({ locked: 1, flux: 2, stale: 3, updating: 4, initiating: 5, loading: 6, error: 7 });
const RUNG_OF_STATE = Object.freeze({
  missing: 'error', unavailable: 'error', loading: 'loading', initiating: 'initiating',
  updating: 'updating', deleting: 'updating', flux: 'flux', locked: 'locked',
});

const options = { development: false, diagnostics: false, report: (error) => console.error(error) };

const queued = new Set();          // handles to redraw in the next flush
const restate = new Set();         // handles whose data-gad-state to recompute
let scheduled = false;
let paced = 0;                     // pace timers running
const drawing = new WeakSet();     // the draws' own recorders, for the guard
let current = null;                // the handle drawing now, for row()

/**
 * Set `development` (a write to an observable from a draw throws),
 * `diagnostics` (every handle records `causes`) and `report(error, handle)`,
 * which hears every draw error and row error.
 */
export function configure({ development, diagnostics, report } = {}) {
  if (report !== undefined) options.report = report;
  if (diagnostics !== undefined) options.diagnostics = diagnostics;
  if (development !== undefined) {
    options.development = development;
    guard_writes(development ? refuse_draw_writes : null);
  }
}

function refuse_draw_writes(handler, key) {
  if (!drawing.has(world.state.context)) return true;
  throw new Error(`a draw wrote ${name_of(handler.proxy)}.${String(key)}: draws are free of side effects`);
}

// A doc's id, read without recording: the caller may stand in a writer's or a draw's recording.
function name_of(object) {
  return object instanceof Doc ? world.withoutRecording(() => object.id) : '(observable)';
}

/**
 * Draw `host` with `draw.call(host, host)` now, and again after anything it
 * read changes. `pace` is a number of ms to throttle redraws to, or `'frame'`
 * for once per display refresh. `active` is an optional `active()` handle that
 * gates draws and state watches independently of DOM `hidden`: while inactive,
 * the host neither draws nor watches docs (keeping its last-drawn DOM) and
 * redraws from current state when shown. Returns the host's handle:
 * `connect()`, `disconnect()`, `request_update(reason)`, `active`, `draws`,
 * `error`, `state` (its `data-gad-state`, or `''`), `waiting`, `reasons` and
 * `causes`. With `diagnostics` configured, `causes` holds for each newest reason
 * `{reason, draw}`, `draw` being the number of the draw it leads to, and for a
 * `change` also `{from, field}`: the doc written (`kind#key`, or
 * `'(observable)'`) and the engine's name of the key. It names the first write
 * that woke the host; later ones before the draw are not recorded.
 * While a draw runs, `error` is null and `waiting` false: they describe that
 * attempt, and after it how it finished. A WAIT keeps the error of what stays
 * drawn.
 */
export function track(host, draw, { pace = 0, name, active: gate = null } = {}) {
  const handle = {
    host, draw, pace, gate,
    name: name ?? host.localName ?? host.constructor?.name ?? 'host',
    connected: false, draws: 0, error: null, waiting: false, state: '',
    pending_cause: null, run_cause: null, // for a traced store: of the next draw and of the last
    reasons: [], causes: [], recorder: null, watches: new Map(), dirty: new Set(), counts: {},
    last_draw: -Infinity, timer: null, unsub_active: null,
    get active() { return is_active(handle); },
    connect() {
      if (handle.connected) return handle;
      handle.connected = true;
      if (gate !== null) {
        handle.unsub_active = gate.on_change((shown) => {
          if (!handle.connected) return;
          if (shown) { note(handle, 'active'); redraw_now(handle); }
          else pause(handle);
        });
      }
      if (is_active(handle)) {
        note(handle, 'connect');
        redraw_now(handle);
      }
      return handle;
    },
    disconnect() {
      if (!handle.connected) return;
      handle.connected = false;
      handle.unsub_active?.();
      handle.unsub_active = null;
      pause(handle);
    },
    request_update(reason = 'request') {
      note(handle, reason);
      if (is_active(handle)) queue(handle);
    },
  };
  return handle.connect();
}

function is_active(handle) {
  return handle.connected && (handle.gate === null || handle.gate.shown);
}

function pause(handle) {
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
 */
export function row(fn, on_error = (error) => error) {
  try {
    return fn();
  } catch (error) {
    if (error === WAIT) throw error;
    report(error, current);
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

function note(handle, reason, detail, followed = detail) {
  keep(handle.reasons, reason);
  const draw = handle.draws + 1;
  if (options.diagnostics) keep(handle.causes, { reason, draw, ...detail });
  if (traced) handle.pending_cause ??= Object.freeze({ reason, draw, ...followed });
}

function keep(list, entry) {
  list.push(entry);
  if (list.length > REASONS_KEPT) list.shift();
}

function report(error, handle) {
  try { options.report(error, handle); } catch { /* a reporter's own failure stops nothing */ }
}

// A change: the host is drawn in the shared flush, at its pace.
function changed(handle, recorder) {
  if (!is_active(handle)) return;
  const cause = options.diagnostics || traced ? cause_of(recorder) : undefined;
  note(handle, 'change', cause, traced ? followed_cause(recorder, cause) : cause);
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

function cause_of(recorder) {
  const { object, key } = invalidation_of(recorder);
  return { from: name_of(object), field: String(key) };
}

// The cause a trace follows: a prepared value's change is put down to what woke that value.
function followed_cause(recorder, cause) {
  if (!cause.field.startsWith('$')) return cause;
  const { object } = invalidation_of(recorder);
  const from = world.withoutRecording(() => prepared_cause(object, cause.field.slice(1))?.from);
  return from === undefined ? cause : { ...cause, from };
}

function clear_pace(handle) {
  if (handle.timer.frame !== undefined) globalThis.cancelAnimationFrame(handle.timer.frame);
  else clearTimeout(handle.timer.timeout);
  handle.timer = null;
  paced--;
}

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
      try { restate_dirty(handle); } catch (error) { errors.push([error, handle]); }
    }
  } finally {
    scheduled = false;
    if (queued.size || restate.size) schedule();
  }
  for (const [error, handle] of errors) report(error, handle);
}

function redraw_now(handle) {
  for (const [error, h] of redraw(handle)) report(error, h);
}

// Draw inside invalidateOnChange with the catch inside the callback: a throw
// that escaped would leave the reads made so far subscribed and the callback
// leaked. Returns the errors to report.
function redraw(handle) {
  if (!is_active(handle)) return [];
  const errors = [];
  handle.recorder?.dispose();
  handle.draws++;
  handle.last_draw = Date.now();
  handle.run_cause = handle.pending_cause;
  handle.pending_cause = null;
  const reader = traced ? { path: [handle.name], cause: handle.run_cause, handle } : null;
  const outer = current;
  current = handle;
  try {
    let own;
    handle.recorder = world.invalidateOnChange(`draw ${handle.name}`, (recorder) => {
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
      } catch (error) {
        if (error === WAIT) { handle.error = previous; handle.waiting = true; return; }
        handle.error = error;
        errors.push([error, handle]);
      }
    }, () => changed(handle, own));
  } finally {
    current = outer;
  }
  if (!is_active(handle)) { pause(handle); return errors; }
  show_state(handle);
  return errors;
}

// The host's data-gad-state and aria-busy, from the shown state of the docs its
// draw read. Each doc has a watch of its own, a recorder apart from the draw's,
// so a state change sets attributes and draws nothing, and costs that one doc's
// watch however many docs the host shows: a list of members passing the one
// delay one by one never re-reads the whole list. A doc with no data shows
// `initiating` from the first draw, and `loading` once its one delay has passed.
function show_state(handle) {
  if (!is_active(handle)) return;
  const docs = new Set(handle.recorder ? observed_by(handle.recorder).filter((o) => o instanceof Doc) : []);
  // A doc the draw reached by a reference it held, not through the store, is read here.
  if (traced) for (const doc of docs) doc.store?.trace?.read(doc, { path: [handle.name], cause: handle.run_cause, handle });
  for (const doc of [...handle.watches.keys()]) if (!docs.has(doc)) unwatch(handle, doc);
  for (const doc of docs) if (!handle.watches.has(doc) || handle.dirty.has(doc)) watch(handle, doc);
  handle.dirty.clear();
  write_state(handle);
}

// After a state change: re-watch only the docs whose state changed.
function restate_dirty(handle) {
  if (!is_active(handle)) return;
  for (const doc of handle.dirty) if (handle.watches.has(doc)) watch(handle, doc);
  handle.dirty.clear();
  write_state(handle);
}

// What one doc adds to the ladder, read in a recorder that marks the doc dirty when it changes.
function watch(handle, doc) {
  unwatch(handle, doc);
  const rungs = [];
  let failed = null;
  // The catch inside the callback, as for a draw: an escaping throw would leak the recorder.
  const recorder = world.invalidateOnChange(`state ${handle.name}`, () => {
    try {
      const r = RUNG_OF_STATE[doc.shown_state];
      if (r !== undefined) rungs.push(r);
      if (doc.shown_stale) rungs.push('stale');
    } catch (error) { failed = error; }
  }, () => {
    if (!is_active(handle) || handle.watches.get(doc)?.recorder !== recorder) return;
    handle.dirty.add(doc);
    restate.add(handle);
    schedule();
  });
  for (const r of rungs) handle.counts[r] = (handle.counts[r] ?? 0) + 1;
  handle.watches.set(doc, { recorder, rungs });
  if (failed !== null) throw failed;
}

function unwatch(handle, doc) {
  const w = handle.watches.get(doc);
  if (w === undefined) return;
  handle.watches.delete(doc);
  w.recorder.dispose();
  for (const r of w.rungs) handle.counts[r]--;
}

function unwatch_all(handle) {
  for (const { recorder } of handle.watches.values()) recorder.dispose();
  handle.watches.clear();
  handle.dirty.clear();
  handle.counts = {};
}

function write_state(handle) {
  let rung = handle.error !== null ? 'error' : '';
  if (rung === '') {
    for (const [r, n] of Object.entries(handle.counts)) {
      if (n > 0 && (rung === '' || RUNGS[r] > RUNGS[rung])) rung = r;
    }
  }
  handle.state = rung;
  const host = handle.host;
  if (typeof host.setAttribute !== 'function') return;
  // `initiating` alone sets no aria-busy: a stylesheet that shows `[aria-busy="true"]` as busy
  // would then flicker before the one delay. A busy doc beneath it still sets it.
  const busy = rung === 'loading' || rung === 'updating' || (rung === 'initiating' && handle.counts.updating > 0);
  set_attribute(host, 'data-gad-state', rung || null);
  set_attribute(host, 'aria-busy', busy ? 'true' : null);
}

// Written only when it changes: a state step that keeps the rung is no mutation of the host.
function set_attribute(host, name, value) {
  if (typeof host.getAttribute === 'function' && host.getAttribute(name) === value) return;
  if (value === null) host.removeAttribute(name); else host.setAttribute(name, value);
}
