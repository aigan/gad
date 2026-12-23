// A traced store's subscription trace, on one page: a
// view's docs read through a prepared value and a relation, a hold no view
// reads, and docs the hub pushes, over a scripted link.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Doc, Store } from '../gad/doc.mjs';
import { Collection } from '../gad/collection.mjs';
import { Link } from '../gad/link.mjs';
import { track, settled } from '../gad/track.mjs';
import { reads_of } from '../gad/engine.mjs';
import { print_subscriptions } from '../gad/devtools.mjs';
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

describe('the subscription trace', () => {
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

  it('prints a collapsed group for each host, with dependents nested, and reads nothing', async () => {
    const { store, conn, answer, view } = await page();
    const release = store.watch_collection(store.peek('list', 'other'));
    view('app-repo-page', repo_page(store));
    await answer('repos#r', {});
    await answer('repo#a', { tree: 't' });
    await answer('tree#t', {});

    const lines = [];
    let depth = 0;
    const write = (text) => lines.push('  '.repeat(depth) + text);
    const out = {
      log: write,
      group: (text) => { write(text); depth++; },
      groupCollapsed: (text) => { write(`+ ${text}`); depth++; },
      groupEnd: () => { depth--; },
    };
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
