// The rules of the wire that both ends follow: how a doc is named, which fields
// a source sets, what a patch does and which docs a doc's relations name. The
// hub and its sources use them, and so do the tab's modules (protocol/wire.md).
//
// @tt-about link
import { deep_freeze } from './engine.mjs';

/** @typedef {{kind: string, key: string}} Ref */

/** How long a load runs before it shows: the one delay. */
export const UPDATING_AFTER_MS = 1000;

/**
 * The doc fields a source sets, each replaced whole and cleared by `null` (wire § A change).
 * @type {readonly ('flux'|'viewers'|'lock'|'not_live')[]}
 */
export const DOC_FIELDS = Object.freeze(['flux', 'viewers', 'lock', 'not_live']);

/**
 * RFC 7396 merge patch of `patch` over `target`: objects merge, `null` deletes a
 * key, anything else replaces. The result is deep-frozen and shares every
 * subtree the patch leaves as it was. A whole doc is always enough: `patch` is
 * an optimisation, to remove if it ever complicates things.
 * @param {{target: unknown, patch: unknown}} merge `patch` a JSON value
 * @returns {unknown}
 */
export function merge_patch({ target, patch }) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return deep_freeze(patch);
  const base = target !== null && typeof target === 'object' && !Array.isArray(target) ? target : {};
  const out = { ...base };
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
 * The keys a relation field holding `value` names, or `null` when it names nothing: it is absent
 * or `null`, or a `many` field holds no list or set.
 * @param {{many?: boolean}} spec
 * @param {unknown} value
 * @returns {Iterable<string>|null}
 */
export function relation_keys(spec, value) {
  if (value === undefined || value === null) return null;
  // The wire makes a key a non-empty string; nothing here checks it.
  if (!spec.many) return [/** @type {string} */ (value)];
  return Array.isArray(value) || value instanceof Set ? /** @type {Iterable<string>} */ (value) : null;
}

/**
 * The ids named by the pushed relations of a doc holding `data`: what the tab and the hub must
 * agree on (wire rule 6). A relation is pushed unless it is declared `push: false`.
 * @param {Readonly<Record<string, {kind: string, many?: boolean, push?: boolean}>>} relations
 * @param {unknown} data
 * @returns {Generator<string>}
 */
export function* referents(relations, data) {
  for (const [field, spec] of Object.entries(relations)) {
    if (spec.push === false) continue;
    const keys = relation_keys(spec, /** @type {Record<string, unknown>|null|undefined} */ (data)?.[field]);
    for (const key of keys ?? []) yield wire_id({ kind: spec.kind, key });
  }
}
