// Rules of the wire that both ends must compute identically (protocol/wire.md).
//
// @tt-about link
import { deep_freeze } from './engine.mjs';

/** @typedef {{kind: string, key: string}} Ref */

/** The classes of a wire error and of a doc's `error`. */
export const ERROR_CLASSES = Object.freeze(/** @type {const} */ (['not_found', 'denied', 'transient', 'internal']));

/** How long a load runs before it shows: the one delay. */
export const UPDATING_AFTER_MS = 1000;

// The longest delay `setTimeout` takes: a longer one fires at once.
export const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * The doc fields a source sets, each replaced whole and cleared by `null` (wire § A change).
 * @type {readonly ('flux'|'viewers'|'lock'|'not_live')[]}
 */
export const DOC_FIELDS = Object.freeze(['flux', 'viewers', 'lock', 'not_live']);

/**
 * A JSON object: neither null nor an array. A merge patch merges one rather than replacing it.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export const is_object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * RFC 7396 merge patch of `patch` over `target`: objects merge, `null` deletes a
 * key, anything else replaces. The result is deep-frozen and shares every
 * subtree the patch leaves as it was.
 * @param {{target: unknown, patch: unknown}} merge `patch` a JSON value
 * @returns {unknown}
 */
export function merge_patch({ target, patch }) {
  if (!is_object(patch)) return deep_freeze(patch);

  /** @type {Record<string, unknown>} */
  const out = is_object(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    // Defined, not assigned: assigning a `__proto__` key would set the prototype.
    else Object.defineProperty(out, key, {
      value: merge_patch({ target: Object.hasOwn(out, key) ? out[key] : undefined, patch: value }),
      enumerable: true, writable: true, configurable: true,
    });
  }
  return Object.freeze(out);
}

/**
 * The id the hub, the link and the cache key a doc by, `kind/key`. A kind holds no slash, or two
 * docs would share an id.
 * @param {Ref} ref
 */
export const wire_id = ({ kind, key }) => {
  if (kind.includes('/')) throw new TypeError(`a kind holds no slash: ${kind}`);
  if (key === undefined) throw new TypeError(`a ${kind} doc needs a key`);
  return `${kind}/${key}`;
};

/**
 * The `[kind, key]` of a `wire_id`, split at its first slash.
 * @param {string} id
 * @returns {[string, string]}
 */
export function parse_wire_id(id) {
  const i = id.indexOf('/');
  return [id.slice(0, i), id.slice(i + 1)];
}

/**
 * The keys a relation field holding `value` names, or `null` when it names nothing: it holds no
 * key, or a `many` field holds no list or set. A key is a non-empty string, so any other entry
 * names no doc, the `undefined` of an empty slot and the `null` JSON writes for it alike.
 * @param {{many?: boolean}} spec
 * @param {unknown} value
 * @returns {string[]|null}
 */
export function relation_keys(spec, value) {
  if (!spec.many) return is_key(value) ? [value] : null;
  return Array.isArray(value) || value instanceof Set ? [...value].filter(is_key) : null;
}

/** @type {(key: unknown) => key is string} */
const is_key = (key) => typeof key === 'string' && key !== '';

/**
 * The ids named by the pushed relations of a doc holding `data`: what the tab and the hub must
 * agree on (wire rule 6). A relation is pushed unless it is declared `push: false`.
 * @param {{relations: Readonly<Record<string, {kind: string, many?: boolean, push?: boolean}>>, data: unknown}} doc
 * @returns {Generator<string>}
 */
export function* pushed_referent_ids({ relations, data }) {
  for (const [field, spec] of Object.entries(relations)) {
    if (spec.push === false) continue;
    const keys = relation_keys(spec, /** @type {Record<string, unknown>|null|undefined} */ (data)?.[field]);
    for (const key of keys ?? []) yield wire_id({ kind: spec.kind, key });
  }
}
