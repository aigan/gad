// @tt-exercises gad/trace.mjs
// A traced store's subscription trace, on one page: a
// view's docs read through a prepared value and a relation, a hold no view
// reads, and docs the hub pushes, over a scripted link.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Doc } from '../gad/doc.mjs';
import { Store } from '../gad/store.mjs';
import { Collection } from '../gad/collection.mjs';
import { Link } from '../gad/link.mjs';
import { track, settled } from '../gad/track.mjs';
import { reads_of, world } from '../gad/engine.mjs';
import { print_subscriptions } from '../gad/trace-print.mjs';
import { stand_in } from './support/host.mjs';
import { scripted, until } from './support/link.mjs';

class Mount extends Doc { static kind = 'mount'; }
class Repo extends Doc {
  static kind = 'repo';
  static relations = { tree: { kind: 'tree', push: false } };
}
class Repos extends Doc {
  static kind = 'repos';
  mount(key) {
    return this.prepared(`repo-mount:${key}`, () => this.store.doc('repo', key).tree?.key);
  }
}
class Tree extends Doc { static kind = 'tree'; }
class Badge extends Doc { static kind = 'badge'; }
class List extends Collection { static kind = 'list'; }

const open = [];
afterEach(() => {
  for (const { link, hosts } of open.splice(0)) {
    for (const h of hosts) h.disconnect();
    link.stop();
  }
});

async function page(options = {}) {
  const store = new Store({ trace: true, ...options }).register(Mount, Repo, Repos, Tree, Badge, List);
  const { transport, conns } = scripted();
  const link = new Link({ store, transport, tab: 't1', push_grace_ms: 100 }).start();
  const hosts = [];
  open.push({ link, hosts });
  const conn = conns[0];
  conn.deliver({ type: 'welcome', build: null, actor: 'user:ann' });
  let ver = 0;
  const answered = new Set();
  // The hub's answer to the open sub of `id` (`kind#key`): the doc whole, then `ok`.
  const answer = async (id, data, pushed = []) => {
    const [kind, key] = id.split('#');
    const sent = await until(() => conn.sent.find((m) => m.type === 'sub' && m.kind === kind && m.key === key && !answered.has(m.id)), `the sub of ${id}`);
    answered.add(sent.id);
    const version = { owner: 'o', ver_base: 1, ver_g: ++ver };
    conn.deliver({ type: 'tx', ...version, changes: [{ kind, key, data }, ...pushed] });
    conn.deliver({ type: 'ok', id: sent.id, version });
    await settled();
  };
  const view = (name, draw) => {
    const h = track(stand_in(name), draw);
    hosts.push(h);
    return h;
  };
  return { store, link, conn, answer, view };
}

const entry = (store, id) => store.subscriptions().findLast((e) => e.id === id);
const path = (e) => e.path?.join(' > ');
const repo_page = (store) => () => { store.doc('repos', 'r').data && store.doc('repos', 'r').mount('a'); };

// An `out` for print_subscriptions that keeps its lines, indented by group.
function printer() {
  const lines = [];
  let depth = 0;
  const write = (text) => lines.push('  '.repeat(depth) + text);
  const out = {
    log: write,
    group: (text) => { write(text); depth++; },
    groupCollapsed: (text) => { write(`+ ${text}`); depth++; },
    groupEnd: () => { depth--; },
  };
  return { lines, out };
}

// A plain trace entry, as `store.subscriptions()` hands them out.
const traced_entry = (fields) => ({ host: null, path: null, after: null, round: 1, read: null, origin: 'request', released: null, ...fields });

const printed = (entries) => {
  const { lines, out } = printer();
  print_subscriptions(entries, out);
  return lines;
};

describe('print_subscriptions', () => {
  it('says how to get a trace when there is none', () => {
    assert.deepEqual(printed(undefined), ['no subscription trace: make the store with new Store({trace: true})']);
  });

  it('puts a path that starts with a doc or a prepared value under no host', () => {
    assert.deepEqual(printed([traced_entry({ id: 'tree#t', path: ['repos#r.mount', 'tree#t'] })]),
      ['round 1: repos#r.mount > tree#t']);
  });

  it('marks what an entry followed unless nested, and what was pushed or released', () => {
    assert.deepEqual(printed([
      traced_entry({ id: 'a#1', after: 'gone#g', round: 2 }),
      traced_entry({ id: 'b#1', origin: 'pushed' }),
      traced_entry({ id: 'c#1', released: 5 }),
      traced_entry({ id: 'd#1', after: 'c#1', round: 2 }),
    ]), [
      'not read: a#1 (after gone#g)',
      'not read: b#1 [pushed]',
      'not read: c#1 [released]',
      '  not read: d#1',
    ]);
  });

  it('nests every dependent of one entry under it, in order', () => {
    const dependent = (key) => traced_entry({ id: `d#${key}`, after: 'a#1', round: 2, read: 2 });
    assert.deepEqual(printed([traced_entry({ id: 'a#1', read: 1 }), dependent('one'), dependent('two')]), [
      'not read: a#1',
      '  not read: d#one',
      '  not read: d#two',
    ]);
  });

  it('nests a dependent under the last entry of a doc read before it', () => {
    const dependent = (key, read) => traced_entry({ id: `d#${key}`, after: 'a#1', round: 2, read });
    assert.deepEqual(printed([
      traced_entry({ id: 'a#1', read: 1, released: 2 }),
      traced_entry({ id: 'a#1', read: 3 }),
      dependent('early', 2),
      dependent('late', 4),
    ]), [
      'not read: a#1 [released]',
      '  not read: d#early',
      'not read: a#1',
      '  not read: d#late',
    ]);
  });

  it('does not nest under a later entry when the one followed is under another host', () => {
    assert.deepEqual(printed([
      traced_entry({ id: 'a#1', host: 'g', read: 1, released: 3 }),
      traced_entry({ id: 'b#1', host: 'h', after: 'a#1', round: 2, read: 2 }),
      traced_entry({ id: 'a#1', host: 'h', read: 4 }),
    ]), [
      '+ g: 1 subscription',
      '  not read: a#1 [released]',
      '+ h: 2 subscriptions',
      '  not read: b#1 (after a#1)',
      '  not read: a#1',
    ]);
  });

  it('prints both of two docs that follow each other, the one read first under the other', () => {
    assert.deepEqual(printed([
      traced_entry({ id: 'a#1', after: 'b#1', round: 2, read: 2 }),
      traced_entry({ id: 'b#1', after: 'a#1', read: 1 }),
    ]), [
      'not read: a#1 (after b#1)',
      '  not read: b#1',
    ]);
  });
});

describe('the subscription trace', () => {
  it('prints a dependent under a doc that is first read after it', async () => {
    const { store, answer, view } = await page();
    const shown = world.observable({ tree: false });
    view('app-repo', () => {
      const repo = store.doc('repo', 'a');
      // Held through `peek`: subscribed, and not read until the draw shows it.
      if (repo.data) repo.prepared('late', () => {
        const label = store.peek('tree', 't').data?.label;
        if (label) store.doc('mount', label).data;
      });
      if (shown.tree) store.doc('tree', 't').data;
    });
    await answer('repo#a', {});
    await answer('tree#t', { label: 'm' });
    assert.deepEqual([entry(store, 'mount#m').after, entry(store, 'tree#t').read], ['tree#t', null]);
    shown.tree = true;
    await settled();
    assert.deepEqual(printed(store.subscriptions()), [
      '+ app-repo: 3 subscriptions',
      '  round 1: app-repo > repo#a',
      '  round 1: app-repo > tree#t',
      '    round 1: app-repo > repo#a.late > mount#m',
    ]);
  });

  it('puts the draw of a reconnect down to connect, not to a request made while disconnected', async () => {
    const { store, view } = await page();
    let reads = false;
    const host = view('app-repo', () => { if (reads) store.doc('tree', 't').data; });
    host.disconnect();
    host.request_update('resize');
    reads = true;
    host.connect();
    assert.equal(entry(store, 'tree#t').cause.reason, 'connect');
  });

  it('names each reader and hold, and counts the dependent rounds', async () => {
    const { store, answer, view } = await page();
    const release = store.watch_collection(store.peek('list', 'other'));
    view('app-repo-page', repo_page(store));
    await answer('repos#r', {}, [{ kind: 'badge', key: 'b', data: {}, pushed: true }, { kind: 'badge', key: 'unread', data: {}, pushed: true }]);
    await answer('repo#a', { tree: 't' });
    await answer('tree#t', {});

    const first = entry(store, 'repos#r');
    assert.equal(path(first), 'app-repo-page > repos#r');
    assert.equal(first.cause.reason, 'connect');
    const repo = entry(store, 'repo#a');
    assert.equal(path(repo), 'app-repo-page > repos#r.repo-mount:a > repo#a');
    const tree = entry(store, 'tree#t');
    assert.equal(path(tree), 'app-repo-page > repos#r.repo-mount:a > repo#a.tree > tree#t');
    assert.deepEqual([first, repo, tree].map((e) => [e.round, e.after]), [[1, null], [2, 'repos#r'], [3, 'repo#a']]);
    for (const e of [first, repo, tree]) {
      assert.equal(e.origin, 'request');
      assert.ok(e.sent !== null && e.data >= e.sent && e.released === null, e.id);
    }
    assert.deepEqual(repo.readers.map((r) => r.path.join(' > ')), ['app-repo-page > repos#r.repo-mount:a']);

    const other = entry(store, 'list#other');
    assert.deepEqual([other.path, other.read, other.readers, other.holds], [null, null, [], [{ what: 'view', count: 1 }]]);
    release();
    assert.ok(entry(store, 'list#other').released !== null);

    const pushed = entry(store, 'badge#b');
    assert.deepEqual([pushed.origin, pushed.sent, pushed.read, pushed.holds], ['pushed', null, null, [{ what: 'grace' }]]);
    view('app-badge', () => { store.doc('badge', 'b').data; });
    const read = entry(store, 'badge#b');
    assert.deepEqual([read.origin, read.sent, path(read)], ['pushed', null, 'app-badge > badge#b']);
    assert.ok(read.read !== null);
    await until(() => entry(store, 'badge#unread').released !== null, 'the grace of the unread push');
    assert.equal(entry(store, 'badge#unread').read, null);
  });

  it('releases the entry of a collection whose sub throws', () => {
    const source = { sub: () => { throw new Error('no sub'); }, unsub: () => {} };
    const store = new Store({ trace: true, source }).register(List);
    assert.throws(() => store.watch_collection(store.peek('list', 'a')), /no sub/);
    assert.ok(entry(store, 'list#a').released !== null);
  });

  it('keeps the entry a collection view holds when a later read\'s sub throws', () => {
    const source = { sub: (_doc, options) => { if (!options) throw new Error('no sub'); }, unsub: () => {} };
    const store = new Store({ trace: true, source }).register(List);
    store.watch_collection(store.peek('list', 'a'));
    assert.throws(() => store.doc('list', 'a'), /no sub/);
    assert.deepEqual([entry(store, 'list#a').released, entry(store, 'list#a').holds], [null, [{ what: 'view', count: 1 }]]);
  });

  it('prints a collapsed group for each host, with dependents nested, and reads nothing', async () => {
    const { store, conn, answer, view } = await page();
    const release = store.watch_collection(store.peek('list', 'other'));
    view('app-repo-page', repo_page(store));
    await answer('repos#r', {});
    await answer('repo#a', { tree: 't' });
    await answer('tree#t', {});

    const { lines, out } = printer();
    const state = () => {
      const { hits, observed, idle, docs } = store.stats();
      const held = store.subscriptions().map((e) => [e.id, e.readers, e.holds]);
      return structuredClone({ hits, observed, idle, docs, held, sent: conn.sent });
    };
    const before = state();
    const { reads, error } = reads_of(() => print_subscriptions(store.subscriptions(), out));
    assert.equal(error, undefined);
    assert.deepEqual(reads, []);
    assert.deepEqual(state(), before);
    assert.deepEqual(lines, [
      '+ app-repo-page: 3 subscriptions',
      '  round 1: app-repo-page > repos#r',
      '    round 2: app-repo-page > repos#r.repo-mount:a > repo#a',
      '      round 3: app-repo-page > repos#r.repo-mount:a > repo#a.tree > tree#t',
      'not read: list#other',
    ]);
    release();
  });

  it('records the host of each entry, also when its name holds a #', async () => {
    const { store, answer, view } = await page();
    view('row#7', repo_page(store));
    await answer('repos#r', {});
    await answer('repo#a', { tree: 't' });
    await answer('tree#t', {});
    assert.deepEqual(['repos#r', 'repo#a', 'tree#t'].map((id) => entry(store, id).host), ['row#7', 'row#7', 'row#7']);
    assert.equal(printed(store.subscriptions())[0], '+ row#7: 3 subscriptions');
  });

  it('puts a read the draw makes after a prepared value changed down to the doc behind it', async () => {
    const { store, answer, view } = await page();
    view('app-mounts', () => {
      const repos = store.doc('repos', 'r');
      const key = repos.data && repos.mount('a');
      if (key) store.doc('mount', key).data;
    });
    await answer('repos#r', {});
    await answer('repo#a', { tree: 't' });
    await answer('tree#t', {});
    await answer('mount#t', {});
    const mount = entry(store, 'mount#t');
    assert.deepEqual([path(mount), mount.cause.from, mount.after, mount.round], ['app-mounts > mount#t', 'tree#t', 'tree#t', 4]);
  });

  it('does not put a rerun down to the value\'s own write', async () => {
    const { store, answer, view } = await page();
    const filter = world.observable({ text: 'a' });
    view('app-repo', () => {
      const repo = store.doc('repo', 'a');
      if (repo.data) repo.prepared('shout', () => {
        // Read by the rerun alone, so its entry has the rerun's cause.
        if (filter.text === 'b') store.doc('mount', 'b').data;
        return `${repo.data.name} ${filter.text}`;
      });
    });
    await answer('repo#a', { name: 'r' });
    filter.text = 'b';
    await settled();
    assert.deepEqual(entry(store, 'mount#b').cause, { reason: 'change' });
  });

  // A traced page whose `repo#a` has a prepared value running `read`.
  const prepared_page = async (read) => {
    const made = await page();
    made.view('app-repo', () => {
      const repo = made.store.doc('repo', 'a');
      if (repo.data) repo.prepared('outer', () => read(made.store));
    });
    await made.answer('repo#a', {});
    return made;
  };

  it('puts a rerun down to the changed doc, not to a prepared value that stayed equal', async () => {
    const { store, answer } = await prepared_page((s) => {
      const first = s.doc('repos', 'r').prepared('first', () => s.doc('tree', 't').data?.label[0]);
      const label = s.doc('tree', 't').data?.label;
      if (label) s.doc('mount', label).data;
      return `${first} ${label}`;
    });
    await answer('tree#t', { label: 'aa' });
    store.apply(store.doc('tree', 't'), { data: { label: 'ab' } });
    await settled();
    assert.deepEqual(entry(store, 'mount#ab').cause, { reason: 'change', from: 'tree#t' });
  });

  it('does not put a rerun down to a prepared value started by the run before', async () => {
    const filter = world.observable({ text: 'a' });
    const { store } = await prepared_page((s) => {
      s.doc('repos', 'r').prepared('one', () => 1);
      if (filter.text === 'b') s.doc('mount', 'b').data;
    });
    filter.text = 'b';
    await settled();
    assert.deepEqual(entry(store, 'mount#b').cause, { reason: 'change' });
  });

  it('puts a rerun down to a doc applied outside any transaction', async () => {
    const { store, answer, view } = await page();
    view('app-repo', () => {
      const repo = store.doc('repo', 'a');
      if (repo.data) repo.prepared('label', () => {
        const label = store.doc('tree', 't').data?.label;
        if (label) store.doc('mount', label).data;
        return label;
      });
    });
    await answer('repo#a', {});
    await answer('tree#t', { label: 'a' });
    store.apply(store.doc('tree', 't'), { data: { label: 'b' } });
    await settled();
    assert.deepEqual(entry(store, 'mount#b').cause, { reason: 'change', from: 'tree#t' });
  });

  it('puts a rerun down to the doc changed last of those it read', async () => {
    const { store, answer, view } = await page();
    view('app-repo', () => {
      const repo = store.doc('repo', 'a');
      if (repo.data) repo.prepared('both', () => {
        const labels = `${store.doc('tree', 'a').data?.label}-${store.doc('tree', 'b').data?.label}`;
        store.doc('mount', labels).data;
        return labels;
      });
    });
    await answer('repo#a', {});
    await answer('tree#a', { label: 'a' });
    await answer('tree#b', { label: 'b' });
    const change = async (keys, label) => {
      world.transaction(() => {
        for (const key of keys) store.apply(store.doc('tree', key), { data: { label } });
      });
      await settled();
    };
    await change(['b', 'a'], 'c');
    assert.deepEqual(entry(store, 'mount#c-c').cause, { reason: 'change', from: 'tree#a' });
    await change(['a', 'b'], 'd');
    assert.deepEqual(entry(store, 'mount#d-d').cause, { reason: 'change', from: 'tree#b' });
  });

  it('puts a read the draw makes after latch_set down to the latched doc', async () => {
    const { store, answer, view } = await page();
    view('app-latch', () => {
      const repo = store.doc('repo', 'a');
      if (repo.data && repo.latch('tab', () => store.doc('tree', 't').data?.label) === 'b') store.doc('mount', 'm').data;
    });
    await answer('repo#a', {});
    await answer('tree#t', { label: 'a' });
    store.doc('repo', 'a').latch_set('tab', 'b');
    await settled();
    assert.equal(entry(store, 'mount#m').cause.from, 'repo#a');
  });

  it('puts a rerun down to a doc staged, unstaged or acknowledged', async () => {
    const { store, answer, view } = await page();
    let runs = 0;
    view('app-draft', () => {
      const repo = store.doc('repo', 'a');
      if (repo.data) repo.prepared('draft', () => {
        store.doc('mount', `run${++runs}`).data;
        return `${repo.doc_new?.name} ${repo.acknowledged}`;
      });
    });
    await answer('repo#a', {});
    store.apply(store.doc('repo', 'a'), { data: { name: 'b' }, by: 'other' });
    await settled();
    const repo = store.doc('repo', 'a');
    for (const write of [() => repo.stage({ name: 'c' }), () => repo.unstage(), () => repo.acknowledge()]) {
      const before = runs;
      write();
      await settled();
      assert.ok(runs > before);
      assert.deepEqual(entry(store, `mount#run${runs}`).cause, { reason: 'change', from: 'repo#a' });
    }
  });

  it('names a local doc\'s prepared value as a reader, until it is torn down', async () => {
    class Pane extends Doc {
      static kind = 'pane';
      static prepared = { label() { return this.store.doc('tree', this.data.k).data?.label; } };
    }
    const { store, view } = await page();
    const pane = store.register(Pane).local('pane', 'p', { k: '1' });
    const host = view('app-pane', () => { pane.label; });
    const { readers, holds } = entry(store, 'tree#1');
    assert.deepEqual([readers.map(({ path: p }) => p.join(' > ')), holds.filter(({ what }) => what === 'observer')], [['app-pane > pane#p.label'], []]);
    host.disconnect();
    await settled();
    const after = entry(store, 'tree#1');
    assert.deepEqual([after.readers, after.released], [[], null]);
  });

  it('names a host that holds a doc only through its state watch', async () => {
    const { store, view } = await page();
    view('app-status', () => { store.doc('mount', 'm').error; });
    await settled();
    const { readers, holds } = entry(store, 'mount#m');
    assert.deepEqual([readers.map(({ path: p }) => p.join(' > ')), holds.filter(({ what }) => what === 'observer')], [['app-status'], []]);
  });

  it('names the host that reads a doc through a reference it held', async () => {
    const { store, view } = await page();
    const doc = store.peek('mount', 'm');
    view('app-held', () => { doc.data; });
    await settled();
    const held = entry(store, 'mount#m');
    assert.equal(path(held), 'app-held > mount#m');
    assert.ok(held.read !== null);
  });

  it('keeps the origin of a sent sub when the hub pushes the doc before answering', async () => {
    const { store, conn, view } = await page();
    view('app-mount', () => { store.doc('mount', 'm').data; });
    await until(() => conn.sent.find((m) => m.type === 'sub' && m.key === 'm'), 'the sub');
    conn.deliver({ type: 'tx', owner: 'o', ver_base: 1, ver_g: 1, changes: [{ kind: 'mount', key: 'm', data: {}, pushed: true }] });
    await settled();
    const mount = entry(store, 'mount#m');
    assert.equal(mount.origin, 'request');
    assert.ok(mount.sent !== null);
  });

  it('counts the holds of the link beyond the views and the store', async () => {
    const { store, link, view } = await page();
    const doc = store.peek('mount', 'm');
    view('app-mount', () => { store.doc('mount', 'm').data; });
    const release = store.watch_collection(doc);
    link.sub(doc);
    link.sub(doc);
    await settled();
    assert.deepEqual(entry(store, 'mount#m').holds, [{ what: 'view', count: 1 }, { what: 'link', count: 2 }]);
    link.unsub(doc);
    link.unsub(doc);
    release();
  });

  it('names a release still being checked, and then an observer it cannot name', async () => {
    const { store } = await page();
    const observer = world.invalidateOnChange(() => store.doc('mount', 'watched').data, () => {});
    store.doc('mount', 'glanced');
    assert.deepEqual(entry(store, 'mount#glanced').holds, [{ what: 'release-pending' }]);
    await settled();
    assert.deepEqual(entry(store, 'mount#watched').holds, [{ what: 'observer' }]);
    observer.dispose();
  });

  it('starts a new entry when a released doc is held again, and says when the idle cache holds one', async () => {
    const { store, answer, view } = await page();
    const read = () => { store.doc('mount', 'm').data; };
    const host = view('app-mount', read);
    await answer('mount#m', {});
    host.disconnect();
    await settled();
    assert.deepEqual([entry(store, 'mount#m').readers, entry(store, 'mount#m').holds], [[], [{ what: 'idle' }]]);
    store.evict_idle();
    assert.ok(entry(store, 'mount#m').released !== null);

    view('app-again', read);
    const all = store.subscriptions().filter((e) => e.id === 'mount#m');
    assert.equal(all.length, 2);
    assert.deepEqual([path(all[1]), all[1].released, all[1].data], ['app-again > mount#m', null, null]);
  });

  it('ends the entry of a push that crossed an unsub', async () => {
    const { store, conn, answer, view } = await page();
    const host = view('app-mount', () => { store.doc('mount', 'm').data; });
    await answer('mount#m', {});
    host.disconnect();
    await settled();
    store.evict_idle();
    const unsub = await until(() => conn.sent.find((m) => m.type === 'unsub'), 'the unsub');
    conn.deliver({ type: 'tx', owner: 'o', ver_base: 1, ver_g: 9, changes: [{ kind: 'mount', key: 'm', data: {}, pushed: true }] });
    conn.deliver({ type: 'ok', id: unsub.id });
    await settled();
    assert.ok(entry(store, 'mount#m').released !== null);
  });

  it('puts a rerun down to a latch that failed, and whose failure ended', async () => {
    const { store, answer, view } = await page();
    let runs = 0;
    view('app-latch', () => {
      const repo = store.doc('repo', 'a');
      if (!repo.data) return;
      repo.prepared('state', () => {
        store.doc('mount', `run${++runs}`).data;
        try {
          return repo.latch('tab', () => {
            if (store.doc('tree', 't').data?.label === 'bad') throw new Error('bad');
          }) ?? 'waiting';
        } catch { return 'failed'; }
      });
    });
    await answer('repo#a', {});
    await answer('tree#t', { label: 'a' });
    for (const label of ['bad', 'c']) {
      const before = runs;
      store.apply(store.doc('tree', 't'), { data: { label } });
      await settled();
      assert.ok(runs > before);
      assert.deepEqual(entry(store, `mount#run${runs}`).cause, { reason: 'change', from: 'repo#a' });
    }
  });

  it('is off by default, and reading it asks for nothing', async () => {
    const run = async (trace, look) => {
      const { store, conn, answer, view } = await page({ trace });
      view('app-repo-page', repo_page(store));
      look(store);
      await answer('repos#r', {});
      await answer('repo#a', { tree: 't' });
      look(store);
      await answer('tree#t', {});
      const { hits, observed, idle, docs } = store.stats();
      return { sent: conn.sent, hits, observed, idle, docs, traced: store.subscriptions() !== undefined };
    };
    const plain = await run(false, () => {});
    const traced = await run(true, (store) => { store.subscriptions(); store.subscriptions(); });
    assert.deepEqual([plain.traced, traced.traced], [false, true]);
    assert.deepEqual({ ...traced, traced: false }, plain);
  });
});
