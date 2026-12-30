// Inspection mode: a developer's view (devtools.mjs) reads docs without loading,
// subscribing or starting anything, and a formatter row stops at a doc the store
// does not hold. The doc, its kinds and the store ask here whether such a view reads.
//
// @tt-about devtools-formatters
import { world } from './engine.mjs';

// Raised while a developer's view reads (`inspect`): a read then loads and starts nothing.
export let inspecting = 0;

/**
 * Internal to Gad's modules. Run `fn` as a view that only reads (gad/devtools.mjs):
 * it records nothing, `store.doc` neither counts nor subscribes, a computed value
 * counts no read, and a prepared or latched value that has not started is
 * `undefined` and stays unstarted.
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function inspect(fn) {
  inspecting++;
  try { return world.withoutRecording(fn); } finally { inspecting--; }
}

/** @type {(() => void)|undefined} */
let note_missing_doc;

/**
 * Read one formatter row. A missing doc makes the whole result unavailable,
 * even if the kind catches the exception from the lookup.
 * @template T
 * @param {() => T} read
 * @returns {T|undefined}
 */
export function inspect_held_value(read) {
  const outer = note_missing_doc;
  let missing = false;
  note_missing_doc = () => { missing = true; };
  try {
    const value = inspect(read);
    return missing ? undefined : value;
  } catch (thrown) {
    if (!missing) throw thrown;
    return undefined;
  } finally {
    note_missing_doc = outer;
  }
}

/** Stop a formatter row before the store constructs a doc it does not hold. */
export function require_held_doc() {
  if (note_missing_doc === undefined) return;
  note_missing_doc();
  throw new Error('an inspected value needs a doc the store does not hold');
}
