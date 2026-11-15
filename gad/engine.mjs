// The engine Gad runs on: one cascade.reactive world that every Gad module
// shares. cascade is vendored unchanged in ./cascade/ (provenance.json there);
// what Gad adds on top of it lives here and in its sibling modules, never in
// the vendored files.
//
// Every import under gad/ is relative, so a consumer that copies gad/ whole
// loads it as /gad/… in a page or worker and by file URL in node.
//
// @tt-about gad-engine
import { getWorld } from './cascade/cascade.mjs';

// The guard track installs in development; null lets every write through.
let write_guard = null;

/** The one reactive world: observable, repeat, invalidateOnChange, transaction, … */
export const world = getWorld({
  name: 'gad',
  // cascade asks before each write to an observable; a guard may throw to refuse it.
  onWriteGlobal: (handler, target, key) => write_guard === null || write_guard(handler, key),
});

/**
 * Internal to Gad's modules. Install `fn(handler, key)` to be asked before
 * every write to an observable, or `null` to remove it. It returns true to let
 * the write through and throws to refuse it.
 */
export function guard_writes(fn) {
  write_guard = fn;
}

/**
 * Run `fn` as a repeater apart from the caller's recording: created inside
 * another repeater, it is not retracted when that one reruns. Takes cascade's
 * `repeat` arguments, `([name,] fn [, options])`.
 *
 * Returns `{repeater, dispose}`. Call `dispose()` to stop it: a cascade
 * repeater's own `dispose()` leaves it running. What it wrote to an
 * `observable()` stays, since those are timeless; whoever ends it deletes that.
 */
export function detached(...args) {
  const last = args[args.length - 1];
  const options = typeof last === 'function' ? {} : args.pop();
  const repeater = world.repeat(...args, { ...options, independent: true });
  let stopped = false;
  return {
    repeater,
    dispose() {
      if (stopped) return;
      stopped = true;
      world.withoutRecording(() => world.retractRepeater(repeater));
    },
  };
}

/**
 * Dispose `recorder`, an invalidator, or nothing when it is `null`, apart from
 * the caller's recording. cascade calls a source's `onRemovedLastObserver`
 * with a recorded read, so a recorder disposed inside a draw would leave that
 * draw observing every doc the disposed one read
 * (test/engine-facts.test.mjs pins it).
 */
export function dispose(recorder) {
  if (recorder) world.withoutRecording(() => recorder.dispose());
}

/**
 * Resolve with the first truthy value `pred()` returns, re-checking when what
 * it read changes; reject when it throws. Nothing observes once it settles,
 * and a caller inside a repeater does not record what `pred` reads.
 */
export function until(pred) {
  return new Promise((resolve, reject) => {
    let invalidator = null;
    let done = false;
    const check = () => {
      if (done) return;
      dispose(invalidator);
      let value;
      try {
        invalidator = world.invalidateOnChange(() => { value = pred(); }, check);
      } catch (error) {
        done = true;
        dispose(invalidator);
        reject(error);
        return;
      }
      if (value) {
        done = true;
        dispose(invalidator);
        resolve(value);
      }
    };
    check();
  });
}

// The two seams below read cascade's internals, not its API, so
// test/engine-facts.test.mjs pins them to the vendored version.

/**
 * Whether anything observes `key` of the observable `object`: TC39's
 * `hasSinks`, asked of one key. Counts the observers on every writing of the
 * key's timeline, without recording the read.
 */
export function has_sinks(object, key) {
  return world.withoutRecording(() => {
    const timeline = object[META].handler.timelines[key];
    if (timeline === undefined) return false;
    for (let writing = timeline.first; writing; writing = writing.next) {
      const set = writing.observers;
      if (set === null || set === undefined) continue;
      if (set.contentsCounter > 0) return true;
      for (let chunk = set.first; chunk; chunk = chunk.next) if (chunk.contentsCounter > 0) return true;
    }
    return false;
  });
}

/**
 * Run `fn` once and say what it read: `{value, error, reads}`, where `reads`
 * lists each `{object, key, stored}` (the observable's proxy) once; `stored`
 * is false for a getter's own name, which cascade records beside what the
 * getter read. Leaves nothing observing and records nothing in the caller.
 */
export function reads_of(fn) {
  let value, error;
  const invalidator = world.invalidateOnChange(() => {
    try { value = fn(); } catch (e) { error = e; }
  }, () => {});
  const reads = sources_of(invalidator).map(({ handler, key }) => (
    { object: handler.proxy, key, stored: Object.hasOwn(handler.target, key) }));
  dispose(invalidator);
  return { value, error, reads };
}

/**
 * The observables (proxies) a recorder, an invalidator or repeater, has read
 * so far, each once, in the order first read. Records nothing.
 */
export function observed_by(recorder) {
  return [...new Set(sources_of(recorder).map(({ handler }) => handler.proxy))];
}

// Each observer set a recorder is in, as the handler and key it belongs to.
function sources_of(recorder) {
  return recorder.sources.map((set) => {
    const root = set.isRoot ? set : set.parent;
    return { handler: root.handler, key: root.key };
  });
}

const META = 'causality';

/**
 * Internal to Gad's modules. Freeze plain objects and arrays all the way
 * down and return the value. cascade compares deep-frozen content, so writing
 * equal content again notifies no reader: that is Gad's `equals`.
 */
export function deep_freeze(value) {
  if (!is_plain_data(value)) return value;
  for (const key of Object.keys(value)) deep_freeze(value[key]);
  return Object.freeze(value);
}

// What cascade compares by content: arrays and plain objects that are not
// observables. An already frozen one is walked too, since its children may not be.
function is_plain_data(value) {
  if (value === null || typeof value !== 'object' || world.isObservable(value)) return false;
  if (Array.isArray(value)) return true;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
