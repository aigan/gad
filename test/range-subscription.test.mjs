import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Collection, collection_view } from '../gad/collection.mjs';
import { Doc } from '../gad/doc.mjs';
import { Store } from '../gad/store.mjs';
import { detached } from '../gad/engine.mjs';
import { RemoteSource, decode, encode } from '../gad/hub-source.mjs';
import { Hub, Source } from '../gad/hub.mjs';
import { Link } from '../gad/link.mjs';
import { in_memory, subscribed_of, until } from './support/link.mjs';

class Matches extends Collection { static kind = 'matches'; }
class Diff extends Doc { static kind = 'diff'; }

// Count at the backing arrays. Iteration, slice, offset-skipping, and a peek past
// the range are all observable, even when they do not contribute an output row.
function measured(array, reads) {
  return new Proxy(array, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) reads.push(Number(prop));
      return Reflect.get(target, prop, receiver);
    },
  });
}

// A source-owned key encodes an extension, zero-based offset and width. The
// example's write side keeps the ordered positions for each extension. Array
// insertion may move later slots on a write. A read can seek by rank directly.
function file_index() {
  const files = [];
  const result_reads = [], candidate_reads = [];
  const corpus = measured(files, candidate_reads);
  const by_extension = new Map();
  function insert(path, rank) {
    const extension = path.split('.').at(-1);
    let bucket = by_extension.get(extension);
    if (!bucket) {
      const positions = [];
      bucket = { positions, index: measured(positions, result_reads) };
      by_extension.set(extension, bucket);
    }
    const slot = files.push(path) - 1;
    bucket.positions.splice(rank ?? bucket.positions.length, 0, slot);
  }
  function page(key) {
    const [extension, start, width] = key.split(':');
    const positions = by_extension.get(extension)?.index ?? [];
    const end = Number(start) + Number(width);
    const members = positions.slice(Number(start), end).map((slot) => ({ kind: 'diff', key: corpus[slot] }));
    return { kind: 'matches', key, data: { has_more: end < positions.length }, members };
  }
  return { insert, page, result_reads, candidate_reads };
}

// A remote owner answers the hub's real upstream sub/unsub. File bodies are
// deliberately larger than a page of pointers, as a tree's file diffs can be.
const diff_text = '+new line\n'.repeat(500);
function rig(t, index, { cache = [], delays = new Map() } = {}) {
  const remote = new RemoteSource({ kinds: ['matches', 'diff'] });
  const hub = new Hub({ ver_base: 'H', sources: [remote], auto: true });
  const upstream = [], downstream = [], sent = [], received = [];
  const wanted = new Set();
  let version = 1;
  function say(msg) {
    downstream.push(msg);
    channel.receive(encode(msg));
  }
  function publish(changes) {
    say({ type: 'tx', owner: 'repo', ver_base: 'R', ver_g: version, changes });
  }
  function answer(msg) {
    if (msg.type === 'unsub') {
      wanted.delete(msg.key);
      say({ type: 'ready', id: msg.id });
    } else if (msg.type === 'sub') {
      if (msg.kind === 'matches') wanted.add(msg.key);
      const doc = msg.kind === 'matches' ? index.page(msg.key)
        : { kind: 'diff', key: msg.key, data: { patch: diff_text } };
      publish([doc]);
      say({ type: 'ready', id: msg.id, version: { ver_base: 'R', ver_g: version } });
    }
  }
  const channel = remote.connect({ send: (line) => {
    const msg = decode(line);
    upstream.push(msg);
    queueMicrotask(async () => {
      if (delays.has(msg.key)) await delays.get(msg.key);
      answer(msg);
    });
  } });
  say({ type: 'welcome', owner: 'repo', ver_base: 'R', build: 's', actor: 'hub', proto: 1 });
  const socket = in_memory(() => hub);
  const transport = ({ on_message, on_close }) => {
    const conn = socket.transport({ on_close, on_message(msg) { received.push(msg); on_message(msg); } });
    return { close: conn.close, send(msg) { sent.push(msg); conn.send(msg); } };
  };
  const store = new Store().register(Matches, Diff);
  const link = new Link({ store, transport, retry_ms: 1, push_grace_ms: 1 });
  link.restore(cache);
  link.start();
  t.after(() => link.stop());
  function open(keys, push_members) {
    const view = collection_view(store, 'matches', keys, { push_members });
    t.after(() => view.dispose());
    return view;
  }
  function refresh() {
    version++;
    publish([...wanted].map(index.page));
  }
  return { open, refresh, store, link, conns: socket.conns, received, sent, upstream, downstream };
}

const changes = (messages) => messages.flatMap((msg) => msg.changes ?? []);
const bodies = (messages) => changes(messages).filter((c) => c.kind === 'diff' && 'data' in c).map((c) => c.key);
const subs = (messages, kind) => messages.filter((m) => m.type === 'sub' && m.kind === kind).map((m) => m.key);
const bytes = (messages) => messages.reduce((n, m) => n + Buffer.byteLength(JSON.stringify(m)), 0);
const ids = (view) => view.combined()?.rows.map((r) => r.id);

it('derives an uncached final range in the in-process Source.load hook on its first subscription', async (t) => {
  // @tt-exercises gad/memory-source.mjs
  const index = file_index();
  for (let n = 1; n <= 1008; n++) index.insert(`file-${n}.js`);
  const key = 'js:1000:8';
  const loads = [];
  const source = new Source({ owner: 'repo', ver_base: 'R', kinds: ['matches'], load(request) {
    loads.push([request.kind, request.key]);
    source.commit([index.page(request.key)]);
  } });
  assert.equal(source.view('matches', key), undefined);
  const hub = new Hub({ ver_base: 'H', sources: [source], auto: true });
  const store = new Store().register(Matches, Diff);
  const link = new Link({ store, transport: in_memory(() => hub).transport }).start();
  t.after(() => link.stop());
  const view = collection_view(store, 'matches', [key], { push_members: false });
  t.after(() => view.dispose());
  await until(() => store.peek('matches', key).live && !link.open.size, 'the final range answered by Source.load');
  assert.deepEqual(loads, [['matches', key]]);
  assert.deepEqual(ids(view), Array.from({ length: 8 }, (_, i) => `diff#file-${1001 + i}.js`));
  assert.equal(view.has_more, false);
  assert.deepEqual(index.result_reads, [1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007]);
  assert.equal(index.candidate_reads.length, 8);
});

it('seeks straight to matches 1001–1008 on a cold subscription, including the continuation check', async (t) => {
  const index = file_index();
  for (let n = 1; n <= 1009; n++) {
    index.insert(`file-${n}.js`);
    if (n % 200 === 0) index.insert(`note-${n}.md`);
  }
  const tab = rig(t, index);
  const view = tab.open(['js:1000:8'], false);
  const ranks = Array.from({ length: 8 }, (_, i) => 1000 + i);
  await until(() => ids(view)?.length === 8 && !tab.link.open.size, 'the first request, directly for a later range');
  assert.deepEqual(ids(view), ranks.map((i) => `diff#file-${i + 1}.js`));
  assert.equal(view.has_more, true);
  assert.deepEqual(index.result_reads, ranks);
  assert.equal(index.candidate_reads.length, 8);
  assert.deepEqual(subs(tab.upstream, 'matches'), ['js:1000:8']);
  assert.deepEqual(subs(tab.upstream, 'diff'), []);

  index.result_reads.length = index.candidate_reads.length = 0;
  const rare = tab.open(['md:0:8'], false);
  const absent = tab.open(['png:0:8'], false);
  await until(() => ids(rare)?.length === 5 && ids(absent)?.length === 0, 'sparse and absent matches');
  assert.deepEqual(ids(rare), Array.from({ length: 5 }, (_, i) => `diff#note-${200 * (i + 1)}.md`));
  assert.deepEqual([rare.has_more, absent.has_more], [false, false]);
  assert.deepEqual(index.result_reads, [0, 1, 2, 3, 4]);
  assert.equal(index.candidate_reads.length, 5, 'five candidates for the sparse term and none for the missing term');
});

it('delivers live search rows and replaces the edge of an eight-result page under the same subscription', async (t) => {
  const index = file_index();
  const files = Array.from({ length: 8 }, (_, i) => `item-${i}.js`);
  files.forEach((path) => index.insert(path));
  const tab = rig(t, index);
  const view = tab.open(['js:0:8'], true);
  await until(() => bodies(tab.received).length === 8 && !tab.link.open.size, 'eight ordinary pushed member bodies');
  assert.equal(view.has_more, false);
  assert.deepEqual(bodies(tab.received).sort(), files);
  assert.deepEqual(subs(tab.upstream, 'diff').sort(), files);
  assert.deepEqual(subs(tab.sent, 'diff'), []);
  assert.deepEqual(index.result_reads, [0, 1, 2, 3, 4, 5, 6, 7]);

  view.hold();
  index.insert('incoming.js', 7);
  index.result_reads.length = index.candidate_reads.length = 0;
  tab.refresh();
  await until(() => view.has_more === true && bodies(tab.received).includes('incoming.js'), 'the replacement row and continuation pushed');
  assert.deepEqual(ids(view), files.map((path) => `diff#${path}`), 'the held selection keeps its position');
  view.release();
  view.acknowledge();
  assert.deepEqual(ids(view), [...files.slice(0, 7), 'incoming.js'].map((path) => `diff#${path}`));
  assert.deepEqual(index.result_reads, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(index.candidate_reads.length, 8);
  assert.deepEqual(subs(tab.sent, 'matches'), ['js:0:8']);
  assert.equal(bodies(tab.received).length, 9, 'only the entering member was pushed');

  const next = tab.open(['js:8:8'], true);
  await until(() => ids(next)?.length === 1, 'the next page discovered through has_more');
  assert.deepEqual(ids(next), ['diff#item-7.js']);
  assert.equal(next.has_more, false);
});

it('browses file identities across two ranges on both hops and fetches only the diff the reader opens', async (t) => {
  const index = file_index();
  for (let i = 0; i < 16; i++) index.insert(`change-${i}.patch`);
  const tab = rig(t, index);
  const keys = ['patch:0:8', 'patch:8:8'];
  const view = tab.open(keys, false);
  let drawn;
  const list = detached(() => { drawn = ids(view); });
  t.after(() => list.dispose());
  await until(() => drawn?.length === 16 && !tab.link.open.size, 'the two pages drawn without file bodies');
  assert.deepEqual(subs(tab.sent, 'matches'), keys);
  assert.deepEqual(subs(tab.upstream, 'matches'), keys);
  assert.deepEqual([subs(tab.sent, 'diff'), subs(tab.upstream, 'diff'), bodies(tab.received), bodies(tab.downstream)], [[], [], [], []]);
  const browsing_bytes = bytes(tab.received);
  assert.ok(browsing_bytes < Buffer.byteLength(diff_text), `browsing took ${browsing_bytes} JSON bytes`);
  const body = detached(() => tab.store.doc('diff', 'change-9.patch').data);
  t.after(() => body.dispose());
  await until(() => tab.store.peek('diff', 'change-9.patch').data?.patch === diff_text, 'the opened diff');
  for (const actual of [subs(tab.sent, 'diff'), subs(tab.upstream, 'diff'), bodies(tab.received), bodies(tab.downstream)]) {
    assert.deepEqual(actual, ['change-9.patch']);
  }
  assert.ok(bytes(tab.received) - browsing_bytes >= Buffer.byteLength(diff_text));
  t.diagnostic(`tab received ${browsing_bytes} JSON bytes for the two ranges and ${bytes(tab.received) - browsing_bytes} more to open one diff`);
});

for (const eager_api of ['collection_view', 'store.doc']) {
  it(`shares an identity-only range with an eager ${eager_api} reader and resumes it after the eager reader leaves`, async (t) => {
    const index = file_index();
    index.insert('first.md');
    const tab = rig(t, index);
    const key = 'md:0:2';
    const lean = tab.open([key], false);
    await until(() => ids(lean)?.length === 1 && !tab.link.open.size, 'the identity-only range');
    assert.deepEqual(subs(tab.upstream, 'diff'), []);
    const held = tab.store.peek('matches', key).version;
    assert.deepEqual(held, { ver_base: 'R', ver_g: 1 });
    const full = eager_api === 'collection_view' ? tab.open([key], true) : null;
    let first_patch;
    const reader = detached(() => {
      const shown = (full ?? tab.store.doc('matches', key)).combined();
      first_patch = shown?.rows[0]?.doc.data?.patch;
    });
    t.after(() => reader.dispose());
    await until(() => first_patch === diff_text && !tab.link.open.size, 'upgraded delivery for the full reader');
    const requests = tab.sent.filter((m) => m.type === 'sub' && m.kind === 'matches');
    assert.deepEqual(requests.map((m) => [m.key, m.push_members ?? true, m.version]), [[key, false, undefined], [key, true, held]]);
    const ready = tab.received.find((m) => m.type === 'ready' && m.id === requests[1].id);
    assert.deepEqual(ready, { type: 'ready', id: requests[1].id, version: held, unchanged: true });
    assert.deepEqual(changes(tab.received).filter((c) => c.kind === 'matches' && 'data' in c).map((c) => c.key), [key],
      'the range body crossed the tab connection once, when it was first requested');
    assert.deepEqual(bodies(tab.received), ['first.md']);
    reader.dispose();
    full?.dispose();
    // Wait until the effective mode is visible at the hub before changing the source.
    await until(() => tab.sent.filter((m) => m.type === 'sub' && m.key === key && m.push_members === false).length >= 2
      && !tab.link.open.size, 'metadata-only delivery after the full reader leaves');
    index.insert('second.md');
    tab.refresh();
    await until(() => ids(lean)?.length === 2, 'the lean reader stays live after downgrade');
    assert.deepEqual(subs(tab.upstream, 'diff'), ['first.md']);
    assert.deepEqual(subs(tab.sent, 'diff'), [], 'the eager reader received the push without a separate member request');
    const before_reconnect = tab.sent.length;
    tab.conns.at(-1).close();
    await until(() => subs(tab.sent.slice(before_reconnect), 'matches').length > 0 && !tab.link.open.size, 'the range resumed');
    const resumes = tab.sent.slice(before_reconnect).filter((m) => m.type === 'sub');
    assert.deepEqual(resumes.map((m) => [m.kind, m.key, m.push_members]), [['matches', key, false]]);
    assert.deepEqual(bodies(tab.received), ['first.md']);
    assert.deepEqual(bodies(tab.downstream), ['first.md']);
  });
}

it('draws restored range identities before welcome and confirms only the range at its cached version', async (t) => {
  const index = file_index();
  const key = 'md:0:2';
  for (const path of ['first.md', 'second.md', 'third.md']) index.insert(path);
  const version = { ver_base: 'R', ver_g: 1 };
  const cache = [
    { kind: 'matches', key, owner: 'repo', version, data: { has_more: true },
      members: [{ kind: 'diff', key: 'first.md' }, { kind: 'diff', key: 'second.md' }] },
    { kind: 'diff', key: 'first.md', owner: 'repo', version, data: { patch: diff_text } },
  ];
  const tab = rig(t, index, { cache });
  const view = tab.open([key], false);
  let drawn;
  const list = detached(() => { drawn = ids(view); });
  t.after(() => list.dispose());
  const range = tab.store.peek('matches', key);
  const cached_row = tab.store.peek('diff', 'first.md');
  assert.deepEqual(drawn, ['diff#first.md', 'diff#second.md']);
  assert.deepEqual([view.has_more, range.cached, subs(tab.sent, 'matches')], [true, true, []]);
  await until(() => range.live && !range.cached && !tab.link.open.size, 'ordinary version confirmation');
  assert.deepEqual(subs(tab.sent, 'matches'), [key]);
  const [resume] = tab.sent.filter((m) => m.type === 'sub');
  assert.deepEqual([resume.kind, resume.key, resume.push_members, resume.version], ['matches', key, false, version]);
  assert.deepEqual(tab.received.find((m) => m.type === 'ready' && m.id === resume.id),
    { type: 'ready', id: resume.id, version, unchanged: true });
  assert.equal(cached_row.cached, true, 'the range cannot confirm a cached member body');
  assert.deepEqual([subs(tab.sent, 'diff'), subs(tab.upstream, 'diff'), bodies(tab.received), bodies(tab.downstream)], [[], [], [], []]);
});

it('keeps the current query on screen when an earlier range answers after it was released', async (t) => {
  const index = file_index();
  index.insert('old.md');
  index.insert('current.js');
  const slow_key = 'md:0:8', current_key = 'js:0:8';
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  const tab = rig(t, index, { delays: new Map([[slow_key, slow]]) });
  const old = tab.open([slow_key], false);
  await until(() => subs(tab.upstream, 'matches').includes(slow_key), 'the previous query reached the source');
  old.dispose();
  const current = tab.open([current_key], false);
  const frames = [];
  const reader = detached(() => {
    const rows = ids(current);
    if (rows) frames.push(rows);
  });
  t.after(() => reader.dispose());
  await until(() => frames.length > 0, 'the current query answers first');
  release();
  await until(() => tab.upstream.some((m) => m.type === 'unsub' && m.key === slow_key) && !tab.link.open.size, 'the late answer and release complete');
  assert.deepEqual(changes(tab.downstream).map((c) => c.key), [current_key, slow_key]);
  for (const frame of frames) assert.deepEqual(frame, ['diff#current.js']);
  assert.deepEqual(subscribed_of(tab.conns[0], [`matches/${slow_key}`, `matches/${current_key}`]), [`matches/${current_key}`]);
  assert.deepEqual([subs(tab.upstream, 'diff'), bodies(tab.received)], [[], []]);
});
