// What the hub (gad/hub.mjs), the in-memory source (gad/memory-source.mjs) and the remote source
// (gad/hub-source.mjs) share. It imports none of them, so they form no cycle through it.
// `Refusal` and `DOC_FIELDS` are imported from gad/hub.mjs.
//
// @tt-about memory-hub
import { DOC_FIELDS, wire_id } from './wire.mjs';

export { DOC_FIELDS };

/** @typedef {import('./hub.mjs').Kind} Kind */
/** @typedef {import('./hub.mjs').Key} Key */
/** @typedef {import('./hub.mjs').DocId} DocId */
/** @typedef {import('./hub.mjs').ErrorClass} ErrorClass */
/** @typedef {import('./hub.mjs').DocFields} DocFields */
/** @typedef {import('./hub.mjs').DocRecord} DocRecord */
/** @typedef {import('./hub.mjs').Stream} Stream */

/** A doc's field as it stands, `null` when unset. @param {Pick<DocRecord, 'fields'> | undefined} d @param {keyof DocFields} f */
export const field_of = (d, f) => d?.fields[f] ?? null;

export const id_of = (/** @type {Kind} */ kind, /** @type {Key} */ key) => /** @type {DocId} */ (wire_id({ kind, key }));
export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** @param {Stream} st @returns {number} */
export const stream_end = (st) => st.items.at(-1)?.end ?? st.at;

/** An action's refusal, answered as `{class, why}` (`not_found`, `denied`, `transient` or `internal`). */
export class Refusal extends Error {
  /** @type {ErrorClass} */ class;
  /** @type {string} */ why;

  /** @param {ErrorClass} error_class @param {string} why */
  constructor(error_class, why) {
    super(why);
    this.class = error_class;
    this.why = why;
  }
}
