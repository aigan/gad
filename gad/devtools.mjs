// The Chrome DevTools formatter for Gad docs: `console.log(doc)` shows
// `kind#key` and the doc's state, and, opened, a table of what the doc holds,
// instead of a Proxy's handler and target. A page imports this module; Chrome
// uses it once "Custom formatters" is enabled in the DevTools settings, which
// no code can do. guide/features/developer-tooling.html shows it.
// `print_subscriptions` prints a traced store's subscriptions as a tree by host,
// through console groups, which need no setting.
//
// A formatter only reads: everything here runs inside `inspect`, which records
// nothing, subscribes no doc and starts no prepared value.
//
// @tt-about devtools-formatters
import { Doc, declared_names, inspect } from './doc.mjs';

/** @typedef {import('./doc.mjs').TracedError} TracedError */
/** @typedef {Omit<import('./trace.mjs').Entry, 'doc'>} Listed An entry as `store.subscriptions()` lists it. */
/** @typedef {string | ['object', {object: unknown}]} Shown A value as `cell` hands it to Chrome. */

const GAD_STYLE = 'color:#994700;font-weight:bold';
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
function failed(thrown) {
  const error = /** @type {Partial<TracedError> | null | undefined} */ (thrown);
  const path = Array.isArray(error?.provenance) ? error.provenance.join(' > ') : '';
  return `error: ${error?.message || thrown}${path ? ` (${path})` : ''}`;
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
      return inspect(() => ['span', {}, ['span', { style: GAD_STYLE }, obj.id], ' ', obj.state]);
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
      for (const name of ['doc_old', 'doc_new', 'members', 'old_members']) {
        if (fields[name] !== undefined) rows.push(row({ name, shown: cell(fields[name]) }));
      }
      for (const name of FACTS) rows.push(row({ name, shown: cell(fields[name]) }));
      for (const name of value_names(/** @type {typeof Doc} */ (doc.constructor))) {
        let shown;
        try { shown = cell(fields[name]); } catch (thrown) { shown = failed(thrown); }
        rows.push(row({ name, shown }));
      }
      return ['table', { style: TABLE_STYLE }, ...rows];
    });
  },
};

// The host that first read `entry`, or null.
/** @param {Listed} entry */
const host_of = (entry) => entry.host;

// The entry among `entries` whose arrival led to `entry`, or undefined. A doc held
// again after a release has several entries: the one that lived when `entry` was read.
/**
 * @param {Listed[]} entries
 * @param {Listed} entry
 * @returns {Listed | undefined}
 */
function followed(entries, entry) {
  if (entry.after === null) return undefined;
  // An entry with an `after` has been read, so it has a `read` time.
  const read = /** @type {number} */ (entry.read);
  return entries.find((e) => e.id === entry.after && (e.released === null || e.released >= read));
}

// The entry each one is printed under. A doc first read after its own arrival led
// to another can follow that other one, so the links are made in read order and
// one that would close a circle is left out.
/** @param {Listed[]} entries */
function parents_of(entries) {
  /** @type {Map<Listed, Listed>} */
  const parents = new Map();
  for (const entry of entries.toSorted((a, b) => (a.read ?? 0) - (b.read ?? 0))) {
    const before = followed(entries, entry);
    let up = before;
    while (up !== undefined && up !== entry) up = parents.get(up);
    if (before !== undefined && up === undefined) parents.set(entry, before);
  }
  return parents;
}

/**
 * @param {Listed} entry
 * @param {boolean} nested
 */
function line_of(entry, nested) {
  const parts = [entry.path ? `round ${entry.round}: ${entry.path.join(' > ')}` : `not read: ${entry.id}`];
  if (!nested && entry.after !== null) parts.push(`(after ${entry.after})`);
  if (entry.origin === 'pushed') parts.push('[pushed]');
  if (entry.released !== null) parts.push('[released]');
  return parts.join(' ');
}

// Print `entries`, each under the one of them it followed.
/**
 * @param {Listed[]} entries
 * @param {Pick<Console, 'log' | 'group' | 'groupEnd'>} out
 */
function print_tree(entries, out) {
  const roots = [];
  /** @type {Map<Listed, Listed[]>} */
  const dependents = new Map();
  const parents = parents_of(entries);
  for (const entry of entries) {
    const before = parents.get(entry);
    if (before === undefined) roots.push(entry);
    else if (dependents.has(before)) dependents.get(before)?.push(entry);
    else dependents.set(before, [entry]);
  }
  /** @type {(entry: Listed, nested: boolean) => void} */
  const print = (entry, nested) => {
    const under = dependents.get(entry);
    if (under === undefined) {
      out.log(line_of(entry, nested));
      return;
    }
    out.group(line_of(entry, nested));
    for (const dependent of under) print(dependent, true);
    out.groupEnd();
  };
  for (const root of roots) print(root, false);
}

/**
 * Print the entries of `store.subscriptions()` as a tree: one collapsed group for
 * each host that first read a doc, in it each entry under the one it followed,
 * then the entries no host read. It reads the plain entries only, so it takes no
 * hold and records nothing.
 *
 * @param {Listed[] | undefined} entries
 * @param {Pick<Console, 'log' | 'group' | 'groupCollapsed' | 'groupEnd'>} [out]
 */
export function print_subscriptions(entries, out = console) {
  if (entries === undefined) {
    out.log('no subscription trace: make the store with new Store({trace: true})');
    return;
  }
  const hosts = Map.groupBy(entries, host_of);
  for (const [host, own] of hosts) {
    if (host === null) continue;
    out.groupCollapsed(`${host}: ${own.length} ${own.length === 1 ? 'subscription' : 'subscriptions'}`);
    print_tree(own, out);
    out.groupEnd();
  }
  print_tree(hosts.get(null) ?? [], out);
}

// gad/ also runs in Node and in a module worker, where there is no window.
// Pushed, never assigned: other libraries' formatters stay.
if (typeof window !== 'undefined') (window.devtoolsFormatters ??= []).push(formatter_doc);
