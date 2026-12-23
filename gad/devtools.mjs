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
import { Doc, inspect } from './doc.mjs';

const GAD_STYLE = 'color:#994700;font-weight:bold';
const TABLE_STYLE = 'border:thin solid grey';
const CELL_STYLE = 'padding:.2em';

/** The facts a doc's state is derived from, as the body lists them. */
const FACTS = ['error', 'lock', 'jobs', 'flux', 'live', 'cached'];

// A value as Chrome takes it: text, or a reference Chrome formats itself. An
// array is never handed over bare, since Chrome reads a bare array as an element.
function cell(value) {
  if (value === undefined) return '...';
  if (value !== null && (typeof value === 'object' || typeof value === 'function')) return ['object', { object: value }];
  return String(value);
}

// A value that threw, as its message and the path its provenance gives.
function failed(thrown) {
  const path = Array.isArray(thrown?.provenance) ? thrown.provenance.join(' > ') : '';
  return `error: ${thrown?.message ?? thrown}${path ? ` (${path})` : ''}`;
}

// The names of a kind's computed values, prepared values and relations, the base kind's first.
function value_names(Kind) {
  const names = new Set();
  const chain = [];
  for (let k = Kind; k && k !== Doc; k = Object.getPrototypeOf(k)) chain.unshift(k);
  for (const k of chain) {
    for (const group of ['computed', 'prepared', 'relations']) {
      if (Object.hasOwn(k, group)) for (const name of Object.keys(k[group])) names.add(name);
    }
  }
  return [...names];
}

const row = (name, shown) => ['tr', {}, ['td', { style: CELL_STYLE }, name], ['td', { style: CELL_STYLE }, shown]];

/** The formatter for docs: `header` owns a `Doc` and nothing else. */
export const formatter_doc = {
  header(obj) {
    try {
      if (!(obj instanceof Doc)) return null;
      return inspect(() => ['span', {}, ['span', { style: GAD_STYLE }, obj.id], ' ', obj.state]);
    } catch {
      return null;
    }
  },
  hasBody() { return true; },
  body(doc) {
    return inspect(() => {
      const rows = [row('doc_db', cell(doc.doc_db))];
      for (const name of ['doc_old', 'doc_new', 'members', 'old_members']) {
        if (doc[name] !== undefined) rows.push(row(name, cell(doc[name])));
      }
      for (const name of FACTS) rows.push(row(name, cell(doc[name])));
      for (const name of value_names(doc.constructor)) {
        let shown;
        try { shown = cell(doc[name]); } catch (thrown) { shown = failed(thrown); }
        rows.push(row(name, shown));
      }
      return ['table', { style: TABLE_STYLE }, ...rows];
    });
  },
};

// The host that first read `entry`, or null. A path without a host starts with a
// doc's `kind#key` or a prepared value's label, and both hold a `#`.
function host_of(entry) {
  const first = entry.path?.[0];
  return first === undefined || first.includes('#') ? null : first;
}

// The entry among `entries` whose arrival led to `entry`, or undefined. A doc held
// again after a release has several entries: the last one read before `entry` counts.
function followed(entries, entry) {
  if (entry.after === null) return undefined;
  return entries.findLast((e) => e.id === entry.after && (e.round ?? 0) === entry.round - 1 && !(e.read > entry.read));
}

function line_of(entry, nested) {
  const parts = [entry.path ? `round ${entry.round}: ${entry.path.join(' > ')}` : `not read: ${entry.id}`];
  if (!nested && entry.after !== null) parts.push(`(after ${entry.after})`);
  if (entry.origin === 'pushed') parts.push('[pushed]');
  if (entry.released !== null) parts.push('[released]');
  return parts.join(' ');
}

// Print `entries`, each under the one of them it followed.
function print_tree(entries, out) {
  const roots = [];
  const dependents = new Map();
  for (const entry of entries) {
    const before = followed(entries, entry);
    if (before === undefined) roots.push(entry);
    else if (dependents.has(before)) dependents.get(before).push(entry);
    else dependents.set(before, [entry]);
  }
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
