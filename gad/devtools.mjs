// The Chrome DevTools formatter for Gad docs: `console.log(doc)` shows
// `kind#key` and the doc's state (kind-dependent state in the body), and, opened, a table of what the doc holds,
// instead of a Proxy's handler and target. A page imports this module; Chrome
// uses it once "Custom formatters" is enabled in the DevTools settings, which
// no code can do. guide/features/developer-tooling.html shows it.
//
// A formatter only reads: everything here runs inside `inspect`, which records
// nothing, subscribes no doc and starts no prepared value.
//
// @tt-about devtools-formatters
import { Doc, state_uses_kind } from './doc.mjs';
import { inspect, inspect_held_value } from './inspect.mjs';
import { declared_names } from './kinds.mjs';

// Re-exported so that imports of print_subscriptions from this module keep working.
export { print_subscriptions } from './trace-print.mjs';

/** @typedef {import('./doc.mjs').TracedError} TracedError */
/** @typedef {string | ['object', {object: unknown}]} Shown A value as `cell` hands it to Chrome. */

const ID_STYLE = 'color:#994700;font-weight:bold';
const TABLE_STYLE = 'border:thin solid grey';
const CELL_STYLE = 'padding:.2em';

/** The facts a doc's state is derived from, as the body lists them. */
const FACTS = ['error', 'lock', 'jobs', 'flux', 'live', 'cached'];

// A value as Chrome takes it: text, or a reference Chrome formats itself. An
// array is never handed over bare, since Chrome reads a bare array as an element.
/**
 * @param {unknown} value
 * @returns {Shown}
 */
function cell(value) {
  if (value === undefined) return '...';
  if (value !== null && (typeof value === 'object' || typeof value === 'function')) return ['object', { object: value }];
  return String(value);
}

// A value that threw, as its message and the path its provenance gives.
/** @param {unknown} thrown */
function error_text(thrown) {
  const error = /** @type {Partial<TracedError> | null | undefined} */ (thrown);
  const path = Array.isArray(error?.provenance) ? error.provenance.join(' > ') : '';
  return `error: ${error?.message || thrown}${path ? ` (${path})` : ''}`;
}

/** @param {() => unknown} read */
function value_cell(read) {
  try { return cell(inspect_held_value(read)); } catch (thrown) { return error_text(thrown); }
}

// The names of a kind's computed values, prepared values and relations, the base kind's first.
/** @param {typeof Doc} Kind */
function value_names(Kind) {
  const base_first = declared_names(Kind).reverse().flat();
  return [...new Set(base_first.map(([, name]) => name))];
}

/** @param {{name: string, shown: Shown}} cells */
const row = ({ name, shown }) => ['tr', {}, ['td', { style: CELL_STYLE }, name], ['td', { style: CELL_STYLE }, shown]];

/** The formatter for docs: `header` owns a `Doc` and nothing else. */
export const formatter_doc = {
  /** @param {unknown} obj */
  header(obj) {
    try {
      if (!(obj instanceof Doc)) return null;
      return inspect(() => {
        const name = ['span', { style: ID_STYLE }, obj.id];
        // State can read computed data or call a kind's own lock rule.
        if (state_uses_kind(obj)) return ['span', {}, name];
        return ['span', {}, name, ' ', obj.state];
      });
    } catch {
      return null;
    }
  },
  hasBody() { return true; },
  /** @param {Doc} doc */
  body(doc) {
    return inspect(() => {
      // A kind's values are read by name.
      const fields = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (doc));
      const rows = [row({ name: 'doc_db', shown: cell(fields.doc_db) })];
      if (state_uses_kind(doc)) {
        rows.unshift(row({ name: 'state', shown: value_cell(() => doc.state) }));
      }
      for (const name of ['doc_old', 'doc_new', 'members', 'old_members']) {
        if (fields[name] !== undefined) rows.push(row({ name, shown: cell(fields[name]) }));
      }
      for (const name of FACTS) rows.push(row({ name, shown: cell(fields[name]) }));
      for (const name of value_names(/** @type {typeof Doc} */ (doc.constructor))) {
        rows.push(row({ name, shown: value_cell(() => fields[name]) }));
      }
      return ['table', { style: TABLE_STYLE }, ...rows];
    });
  },
};

// gad/ also runs in Node and in a module worker, where there is no window.
// Pushed, never assigned: other libraries' formatters stay.
if (typeof window !== 'undefined') (window.devtoolsFormatters ??= []).push(formatter_doc);
