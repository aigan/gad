// `print_subscriptions` prints a traced store's subscriptions as a tree by host,
// through console groups, which need no setting. It reads the plain entries of
// gad/trace.mjs only.
//
// @tt-about gad-doc

/** @typedef {Omit<import('./trace.mjs').Entry, 'doc'>} Listed An entry as `store.subscriptions()` lists it. */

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

// The entry each one is printed under: the one it followed, when the same host
// first read both. It is looked up in `all`, since among one host's entries alone
// a later life of the doc would pass for it. A doc first read after its own
// arrival led to another can follow that other one, so the links are made in read
// order and one that would close a circle is left out.
/**
 * @param {{entries: Listed[], all: Listed[]}} lists
 */
function parents_of({ entries, all }) {
  /** @type {Map<Listed, Listed>} */
  const parents = new Map();
  for (const entry of entries.toSorted((a, b) => (a.read ?? 0) - (b.read ?? 0))) {
    const found = followed(all, entry);
    const before = found?.host === entry.host ? found : undefined;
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
 * @param {{entries: Listed[], all: Listed[]}} lists
 * @param {Pick<Console, 'log' | 'group' | 'groupEnd'>} out
 */
function print_tree({ entries, all }, out) {
  const roots = [];
  /** @type {Map<Listed, Listed[]>} */
  const dependents = new Map();
  const parents = parents_of({ entries, all });
  for (const entry of entries) {
    const before = parents.get(entry);
    if (before === undefined) {
      roots.push(entry);
      continue;
    }
    const list = dependents.get(before);
    if (list === undefined) dependents.set(before, [entry]);
    else list.push(entry);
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
    print_tree({ entries: own, all: entries }, out);
    out.groupEnd();
  }
  print_tree({ entries: hosts.get(null) ?? [], all: entries }, out);
}
