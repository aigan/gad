// Kind registration: the check of a kind's names, and the getters its static
// `computed`, `prepared` and `relations` groups put on its prototypes.
//
// @tt-about gad-doc
import { world } from './engine.mjs';
import { traced, frame, run_as_reader } from './trace.mjs';
import { relation_keys } from './wire.mjs';
import { Doc, base_prototypes, computed_counts_of, label_of, with_provenance } from './doc.mjs';
import { inspecting } from './inspect.mjs';

// The two properties an engine observable answers itself, whatever its class
// defines: a read of the doc never gives what a getter of either name computes
// (test/engine-facts.test.mjs).
const ENGINE_NAMES = new Set(['cascadeMetadataObject', 'cascadeTimelinesObject']);

// The static groups of a kind, each with what installs it: `install_kind` installs
// these, and `declared_names` lists their names for the name checks.
const INSTALLERS = { computed: install_computed, prepared: install_prepared, relations: install_relations };
/** @typedef {keyof typeof INSTALLERS} Group */

/**
 * Internal to Gad's modules. Check a kind's names and put its getters on its prototypes.
 * @param {typeof Doc} Kind
 */
export function install_kind(Kind) {
  check_names(Kind);
  // Each class's own statics go on its own prototype, so a subclass inherits and overrides as JavaScript does.
  for (let level = Kind; level !== Doc; level = Object.getPrototypeOf(level)) {
    for (const [group, install] of Object.entries(INSTALLERS)) {
      if (Object.hasOwn(level, group)) install(level, Kind.kind);
    }
  }
}

/**
 * Internal to Gad's modules. The computed, prepared and relation names a kind
 * and its base kinds declare: one list of `[group, name]` for each class below
 * `Doc`, the kind's own first.
 * @param {typeof Doc} Kind
 */
export function declared_names(Kind) {
  if (Kind === undefined) throw new TypeError('declared_names needs a kind');
  /** @type {[Group, string][][]} */
  const levels = [];
  for (let level = Kind; level !== Doc; level = Object.getPrototypeOf(level)) {
    /** @type {[Group, string][]} */
    const names = [];
    for (const group of /** @type {Group[]} */ (Object.keys(INSTALLERS))) {
      if (!Object.hasOwn(level, group)) continue;
      for (const name of Object.keys(level[group])) names.push([group, name]);
    }
    levels.push(names);
  }
  return levels;
}

// One name is one value: computed, prepared and relation names may not meet, in one class or
// along its chain, nor shadow what Doc itself defines or stores, or take a name the engine keeps.
/** @param {typeof Doc} Kind */
function check_names(Kind) {
  /** @type {Map<string, Group>} */
  const seen = new Map();
  const bases = [...base_prototypes].filter((base) => base.isPrototypeOf(Kind.prototype));
  // A library base's stored fields are own properties its constructor sets, on no prototype.
  const stored = [Doc.prototype, ...bases].map((owner) => [owner, new owner.constructor('')]);
  for (const [group, name] of declared_names(Kind).flat()) {
    const other = seen.get(name);
    if (other !== undefined && other !== group) throw new TypeError(`${Kind.kind}.${name} is both ${other} and ${group}`);
    if (ENGINE_NAMES.has(name)) throw new TypeError(`${Kind.kind}.${name} is a name the engine keeps for its own bookkeeping`);
    // Only a computed `data` may replace Doc's getter: it makes a derived doc.
    if (!(name === 'data' && group === 'computed') && name in Doc.prototype) throw new TypeError(`${Kind.kind}.${name} shadows Doc's own ${name}`);
    for (const base of bases) {
      if (Object.hasOwn(base, name)) throw new TypeError(`${Kind.kind}.${name} shadows ${base.constructor.name}'s own ${name}`);
    }
    for (const [owner, fields] of stored) {
      if (Object.hasOwn(fields, name)) throw new TypeError(`${Kind.kind}.${name} shadows ${owner.constructor.name}'s own ${name}`);
    }
    seen.set(name, group);
  }
}

// A getter on `Kind`'s prototype for each entry of one of its static groups, each a function.
/**
 * @param {typeof Doc} Kind the class whose own group is installed
 * @param {string} registered the kind being registered, which `Kind` may be a base of
 * @param {Record<string, unknown>} group
 * @param {(name: string, fn: (this: Doc) => unknown) => (this: Doc) => unknown} getter
 */
function install_getters(Kind, registered, group, getter) {
  for (const [name, fn] of Object.entries(group)) {
    if (typeof fn !== 'function') throw new TypeError(`${registered}.${name} is not a function`);
    Object.defineProperty(Kind.prototype, name, { configurable: true, get: getter(name, /** @type {(this: Doc) => unknown} */ (fn)) });
  }
}

// A static prepared entry is a getter that asks for the prepared value.
/**
 * @param {typeof Doc} Kind
 * @param {string} registered
 */
function install_prepared(Kind, registered) {
  install_getters(Kind, registered, Kind.prepared,
    (name, fn) => /** @this {Doc} */ function () { return this.prepared(name, fn); });
}

// A relation is a lazy computed over the keys in `data[field]`: the referent
// doc, or a frozen array of them, `undefined` while data or any referent is
// missing and `null` when loaded data supplies no key or list. It reads every
// referent before deciding.
/**
 * @param {typeof Doc} Kind
 * @param {string} registered
 */
function install_relations(Kind, registered) {
  for (const [field, spec] of Object.entries(Kind.relations)) {
    if (typeof spec?.kind !== 'string') throw new TypeError(`${registered}.${field} names no kind`);
    Object.defineProperty(Kind.prototype, field, {
      configurable: true,
      /** @this {Doc} */
      get() {
        try {
          const data = this.data;
          if (data === undefined) return undefined;
          const keys = relation_keys(spec, data?.[field]);
          if (keys === null) return null;
          const read = () => {
            if (spec.many) return this.store.gather(spec.kind, keys);
            const [key] = keys;
            const doc = this.store.doc(spec.kind, key);
            return doc.data === undefined ? undefined : doc;
          };
          const reader = traced && this.store.trace ? frame() : null;
          return reader ? run_as_reader({ ...reader, path: [...reader.path, label_of(this, field)] }, read) : read();
        } catch (thrown) {
          throw with_provenance(thrown, { label: label_of(this, field) });
        }
      },
    });
  }
}

// A getter for each computed value, with read and error counts; how computed values
// behave is described in gad-doc, Computed values.
/**
 * @param {typeof Doc} Kind the class whose own `computed` is installed
 * @param {string} registered the kind being registered, which `Kind` may be a base of
 */
function install_computed(Kind, registered) {
  install_getters(Kind, registered, Kind.computed, (name, fn) => {
    computed_counts_of(registered, name);
    return /** @this {Doc} */ function () {
      // The counts of the doc's own kind: several kinds may inherit this getter.
      const counts = computed_counts_of(world.withoutRecording(() => this.kind), name);
      if (!inspecting) counts.reads++;
      try {
        return fn.call(this);
      } catch (thrown) {
        if (!inspecting) counts.errors++;
        throw with_provenance(thrown, { label: label_of(this, name) });
      }
    };
  });
}
