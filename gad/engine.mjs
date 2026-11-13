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

/** The one reactive world: observable, repeat, invalidateOnChange, transaction, … */
export const world = getWorld({ name: 'gad' });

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
      world.retractRepeater(repeater);
    },
  };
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
      invalidator?.dispose();
      let value;
      try {
        invalidator = world.invalidateOnChange(() => { value = pred(); }, check);
      } catch (error) {
        done = true;
        invalidator?.dispose();
        reject(error);
        return;
      }
      if (value) {
        done = true;
        invalidator.dispose();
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
  const reads = invalidator.sources.map((set) => {
    const root = set.isRoot ? set : set.parent;
    return { object: root.handler.proxy, key: root.key, stored: Object.hasOwn(root.handler.target, root.key) };
  });
  invalidator.dispose();
  return { value, error, reads };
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
