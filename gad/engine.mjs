// The engine Gad runs on: one @liquefy/reactive world that every Gad module
// shares. The engine is the npm package @liquefy/reactive, kept beside gad/
// as reactive/; what Gad adds on top of it lives here and in its sibling
// modules, never in the engine's files.
//
// Every import under gad/ is relative, and this one is the only one that leaves
// gad/, so a consumer that copies gad/ whole with reactive/ beside it loads it as
// /gad/… in a page or worker and by file URL in node.
//
// @tt-about gad-engine
import { getWorld } from '../reactive/src/cascade.js';

/** @typedef {(handler: {proxy: object}, key: string | symbol) => boolean} WriteGuard */
/** @typedef {{onRefresh?: (repeater: object) => void, [option: string]: unknown}} RepeatOptions */
/** @typedef {'property' | 'keys' | 'elements' | 'prototype'} ReadKind what the engine's `sourcesOf` says was read */

// The guard track installs in development; null lets every write through.
/** @type {WriteGuard | null} */
let write_guard = null;

/** @typedef {(key: string | symbol | undefined, value: unknown, operation: string) => void} WriteCheck the engine's `checkWrite` */

/** The array methods that change the array. */
const ARRAY_WRITES = new Set(['push', 'unshift', 'pop', 'shift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin']);

/** The checks `guard_array_methods` made. @type {WeakSet<WriteCheck>} */
const guarding_checks = new WeakSet();

/** The one reactive world: observable, repeat, invalidateOnChange, transaction, … */
export const world = getWorld({
  name: 'gad',
  // The engine asks before each write to an observable, but for an array method's; a guard
  // may throw to refuse it.
  onWriteGlobal: (handler, target, key) => write_guard === null || write_guard(handler, key),
  // Asked before each read, so also when an array method is looked up to be called.
  onReadGlobal: (handler, target, key) => {
    if (Array.isArray(target) && ARRAY_WRITES.has(key)) guard_array_methods(handler);
    return true;
  },
});

// The engine asks an array method's write only of the array's own `checkWrite`, so the guard
// is asked from there, before the check the array may already have.
// test/engine-facts.test.mjs pins which hooks are asked.
/** @param {{proxy: object}} handler an observable array's */
function guard_array_methods(handler) {
  const meta = /** @type {{checkWrite?: WriteCheck}} */ (world.innerMeta(handler.proxy));
  const own_check = meta.checkWrite;
  if (own_check !== undefined && guarding_checks.has(own_check)) return;
  /** @type {WriteCheck} */
  const check = (key, value, operation) => {
    // The other operations are a write `onWriteGlobal` was asked, and each element a method adds.
    if (ARRAY_WRITES.has(operation)) write_guard?.(handler, operation);
    own_check?.(key, value, operation);
  };
  guarding_checks.add(check);
  meta.checkWrite = check;
}

/**
 * Internal to Gad's modules. Install `fn(handler, key)` to be asked before
 * every write to an observable, or `null` to remove it. It returns true to let
 * the write through and throws to refuse it. An array method that changes an
 * observable array asks once, with the method's name as `key`. The engine's
 * `assignArray`, which Gad does not use, is not asked about.
 * @param {WriteGuard | null} fn
 */
export function guard_writes(fn) {
  write_guard = fn;
}

/**
 * Internal to Gad's modules. Whether what runs now is being recorded, as a draw
 * or a computed value is. The engine documents no such question;
 * test/engine-facts.test.mjs pins the field that answers it.
 */
export const recording = () => world.state.inActiveRecording;

/**
 * Run `fn` as a repeater apart from the caller's recording: created inside
 * another repeater, it is not retracted when that one reruns. Takes the engine's
 * `repeat` arguments, `([name,] fn [, options])`.
 *
 * Returns `{repeater, dispose}`. Call `dispose()` to stop it: an engine
 * repeater's own `dispose()` leaves it running. What it wrote to an
 * `observable()` stays, since those are timeless; whoever ends it deletes that.
 * A first run that throws leaves nothing running, and the error reaches the
 * caller.
 *
 * @param {[fn: (repeater: object) => void, options?: RepeatOptions | null]
 *   | [name: string, fn: (repeater: object) => void, options?: RepeatOptions | null]} args
 * @returns {{repeater: object, dispose: () => void}}
 */
export function detached(...args) {
  const last = args[args.length - 1];
  // `repeat` accepts null or undefined options.
  /** @type {RepeatOptions} */
  const options = typeof last === 'function' ? {} : (/** @type {RepeatOptions | null | undefined} */ (args.pop()) ?? {});
  // A first run that throws returns no repeater; `onRefresh` is handed it before the run.
  /** @type {object | null} */
  let started = null;
  const onRefresh = (/** @type {object} */ repeater) => {
    started = repeater;
    options.onRefresh?.(repeater);
  };
  try {
    // The first run is synchronous: under a caller's pause it would read nothing and never rerun.
    const repeater = with_recording(() => world.repeat(...args, { ...options, onRefresh, independent: true }));
    return { repeater, dispose: () => world.retractRepeater(repeater) };
  } catch (thrown) {
    if (started !== null) world.retractRepeater(started);
    throw thrown;
  }
}

/**
 * Internal to Gad's modules. Lift the caller's `withoutRecording` pause while
 * `fn` starts a recorder. The engine documents no way to resume.
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function with_recording(fn) {
  const paused = world.state.recordingPaused;
  if (paused === 0) return fn();
  world.state.recordingPaused = 0;
  try {
    return fn();
  } finally {
    world.state.recordingPaused = paused;
    // An empty pause makes the engine recompute what it is recording.
    world.withoutRecording(() => {});
  }
}

/**
 * Resolve with the first truthy value `pred()` returns, re-checking when what
 * it read changes; reject when it throws. Nothing observes once it settles,
 * and a caller inside a repeater does not record what `pred` reads.
 * @template T
 * @param {() => T} pred
 * @returns {Promise<NonNullable<T>>}
 */
export function until(pred) {
  return new Promise((resolve, reject) => {
    // The engine runs `check` once when what `pred` read changes, and that
    // invalidator then observes nothing: each check makes its own.
    const check = () => {
      /** @type {T | undefined} */
      let value;
      let error;
      let threw = false;
      // The writer that runs `check` may have paused recording.
      const invalidator = with_recording(() => world.invalidateOnChange(() => {
        try { value = pred(); } catch (e) { error = e; threw = true; }
      }, check));
      if (!threw && !value) return;
      invalidator.dispose();
      if (threw) reject(error);
      else resolve(/** @type {NonNullable<T>} */ (value));
    };
    check();
  });
}

// The engine's `sourcesOf` lists what a recorder read, and its `hasObservers`
// tells whether a key is observed; Gad's modules call that on `world`
// themselves. test/engine-facts.test.mjs pins what both answer.

/**
 * Run `fn` once and say what it read: `{value, error, reads}`, where `reads`
 * lists each `{object, key, kind, stored}` once, `object` being the
 * observable. `kind` and `key` are the engine's: `'property'` with the name read;
 * `'prototype'` with a null key for every getter and method `fn` reached on
 * the object's prototype, one entry for them all; `'keys'` and `'elements'`
 * with a null key. `stored` is true for a property the object holds itself,
 * so what a getter read is stored and the getter is not. Leaves nothing
 * observing and records nothing in the caller.
 * @template T
 * @param {() => T} fn
 * @returns {{value: T | undefined, error: unknown,
 *   reads: {object: object, key: string | symbol | null, kind: ReadKind, stored: boolean}[]}}
 */
export function reads_of(fn) {
  /** @type {T | undefined} */
  let value;
  let error;
  const invalidator = with_recording(() => world.invalidateOnChange(() => {
    try { value = fn(); } catch (e) { error = e; }
  }, () => {}));
  const reads = world.sourcesOf(invalidator).map(({ object, key, kind }) => (
    { object, key, kind: /** @type {ReadKind} */ (kind), stored: kind === 'property' && holds(object, /** @type {string | symbol} */ (key)) }));
  invalidator.dispose();
  return { value, error, reads };
}

// Whether an observable holds `key` itself now. Its target cannot say: once a key has been
// read, its value is kept apart from the target. The engine's handler is asked directly,
// since `Object.hasOwn` on the observable of a sealed object throws. Records nothing.
/**
 * @param {object} object an observable
 * @param {string | symbol} key
 * @returns {boolean}
 */
function holds(object, key) {
  const { handler, target } = world.innerMeta(object);
  return world.withoutRecording(() => handler.getOwnPropertyDescriptor(target, key) !== undefined);
}

/**
 * The observables a recorder, an invalidator or repeater, has read so far,
 * each once, in the order first read. Records nothing.
 */
export function observed_by(recorder) {
  return [...new Set(world.sourcesOf(recorder).map(({ object }) => object))];
}

/**
 * Internal to Gad's modules. What invalidated `recorder`: `{object, key}`, the
 * observable written and the key the engine names for it. Read it in the
 * invalidator's callback. The engine documents neither field;
 * test/engine-facts.test.mjs pins both.
 * @param {{invalidatedByObject?: object, invalidatedByKey?: string | symbol}} recorder both set once invalidated
 * @returns {{object: object, key: string | symbol}}
 */
export function invalidation_of(recorder) {
  return {
    object: /** @type {object} */ (recorder.invalidatedByObject),
    key: /** @type {string | symbol} */ (recorder.invalidatedByKey),
  };
}

/**
 * Internal to Gad's modules. Freeze plain objects and arrays all the way
 * down and return the value. The engine compares deep-frozen content, so writing
 * equal content again notifies no reader: that is Gad's `equals`. Content that
 * reaches itself throws a `TypeError`.
 * @template T
 * @param {T} value
 * @param {Set<object>} [above] the objects the walk is inside
 * @param {boolean} [data_only] refuse what a doc cannot store
 * @returns {T}
 */
export function deep_freeze(value, above = new Set(), data_only = false) {
  if (!is_plain_data(value)) {
    if (data_only && (typeof value === 'function' || (value !== null && typeof value === 'object'))) {
      throw new TypeError('doc data holds only plain objects, arrays and primitive values');
    }
    return value;
  }
  const node = /** @type {Record<string, unknown>} */ (value);
  if (above.has(node)) throw new TypeError('a cyclic value cannot be frozen');
  // The walk below sees only enumerable string keys: what a doc stores has no other own
  // property (an array's `length` aside) and no accessor, either of which could stay mutable.
  if (data_only && Reflect.ownKeys(node).some((key) => !(Array.isArray(node) && key === 'length') && !is_data_property(node, key))) {
    throw new TypeError('doc data holds only enumerable, string-keyed values');
  }
  above.add(node);
  for (const key of Object.keys(node)) deep_freeze(node[key], above, data_only);
  above.delete(node);
  return Object.freeze(value);
}

/**
 * Internal to Gad's modules. `deep_freeze` for what a doc stores: a function, a
 * class instance or an observable anywhere in it throws a `TypeError`.
 */
export const freeze_data = (value) => deep_freeze(value, new Set(), true);

/** @param {object} value @param {string|symbol} key an own key of `value` */
function is_data_property(value, key) {
  const property = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(value, key));
  return typeof key === 'string' && property.enumerable === true && 'value' in property;
}

// What the engine compares by content: arrays and plain objects that are not
// observables. An already frozen one is walked too, since its children may not be.
function is_plain_data(value) {
  if (value === null || typeof value !== 'object' || world.isObservable(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (Array.isArray(value)) return prototype === Array.prototype;
  return prototype === Object.prototype || prototype === null;
}
