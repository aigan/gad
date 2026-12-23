// Reads that stay requests (gad/request.mjs): the three read modes, deadline,
// abort, stale completion, retry with backoff or at the host's `wake`, `active` holding a hidden
// host's reads, and the state a request-fed doc shows. Every load here is a
// deferred the test answers, so each async step is controlled.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { world } from '../gad/engine.mjs';
import { Doc, Store, UPDATING_AFTER_MS } from '../gad/doc.mjs';
import { request, active, wake, backoff, on_wake, MODES, READ_DEADLINE_MS, RETRY_MS } from '../gad/request.mjs';
import { track, settled, configure } from '../gad/track.mjs';

class Quota extends Doc {
  static kind = 'quota';
  static computed = { left() { const d = this.data; return d && d.limit - d.used; } };
}
class Board extends Doc { static kind = 'board'; }
class Cpu extends Doc { static kind = 'cpu'; }

// A load whose every call waits until the test answers or fails it.
function loader() {
  const calls = [];
  const load = (key, { signal, doc }) => new Promise((resolve, reject) => {
    calls.push({ key, signal, doc, resolve, reject });
  });
  return { load, calls };
}

function store() {
  const subs = [];
  const s = new Store({ source: { sub(d) { subs.push(d.id); }, unsub() {} } }).register(Quota, Board, Cpu);
  return { s, subs };
}

// Let every queued microtask and promise continuation run.
async function drain() { for (let i = 0; i < 20; i++) await null; }

const state = (doc) => world.withoutRecording(() => doc.state);

describe('join', () => {
  it('twenty joined asks produce one load, and every caller settles with its answer', async () => {
    const { s } = store();
    const { load, calls } = loader();
    const quota = request(Quota, load);
    const doc = s.doc('quota', 'q');
    const asks = Array.from({ length: 20 }, () => quota.read(doc));
    await drain();
    assert.equal(calls.length, 1);
    calls[0].resolve({ limit: 10, used: 3 });
    await Promise.all(asks);
    assert.deepEqual(doc.data, { limit: 10, used: 3 });
    assert.equal(doc.left, 7);
  });

  it('reads nothing once the doc answered or failed', async () => {
    const { s } = store();
    const { load, calls } = loader();
    const quota = request(Quota, load);
    const ok = s.doc('quota', 'ok');
    const bad = s.doc('quota', 'bad');
    const a = quota.read(ok);
    const b = quota.read(bad);
    await drain();
    calls[0].resolve({ limit: 1, used: 0 });
    calls[1].reject({ class: 'not_found', why: 'no such quota' });
    await Promise.all([a, b]);
    await quota.read(ok);
    await quota.read(bad);
    assert.equal(calls.length, 2);
    assert.equal(bad.error.class, 'not_found');
  });

  it('reads again on request after a refused action source becomes reachable', { timeout: 1000 }, async () => {
    const { s } = store();
    const source = s.doc('board', 'source');
    s.apply(source, { data: { ready: true } });
    s.set_facts(source, { live: true, unreachable: { why: 'router disconnected' } });
    let reads = 0;
    let sent = 0;
    const cpu = request(Cpu, () => {
      reads++;
      return source.action('cpu', { dry_run: true }, {
        via() {
          sent++;
          return { result: { pct: 12 } };
        },
      });
    });
    const doc = s.doc('cpu', 'remote');

    await cpu.read(doc);
    assert.equal(sent, 0);
    assert.deepEqual(doc.error, {
      class: 'internal',
      why: 'board#source: its source is unreachable: router disconnected',
    });

    s.set_facts(source, { unreachable: null });
    wake();
    await cpu.read(doc);
    assert.equal(reads, 1);
    assert.equal(doc.error.class, 'internal');

    await cpu.read(doc, { mode: 'again' });
    assert.equal(sent, 1);
    assert.deepEqual(doc.data, { pct: 12 });
    assert.equal(doc.error, null);
  });

  it('reads a doc again whose read was cancelled before it answered, and lets its waiters go', async () => {
    const { s } = store();
    const { load, calls } = loader();
    const quota = request(Quota, load);
    const doc = s.doc('quota', 'q');
    const first = quota.read(doc);
    await drain();
    quota.cancel(doc);
    await first; // let go without an answer
    assert.ok(calls[0].signal.aborted);
    assert.equal(doc.reading, false);
    assert.equal(doc.data, undefined);
    calls[0].resolve({ limit: 9, used: 9 }); // a late answer of the cancelled read
    await drain();
    assert.equal(doc.data, undefined);
    const second = quota.read(doc);
    await drain();
    assert.equal(calls.length, 2);
    calls[1].resolve({ limit: 2, used: 1 });
    await second;
    assert.equal(doc.left, 1);
  });
});

describe('again', () => {
  it('performs one follow-up after the current read however often it is asked', async () => {
    const { s } = store();
    const { load, calls } = loader();
    const board = request(Board, load, { mode: 'again' });
    const doc = s.doc('board', 'b');
    const first = board.read(doc);
    await drain();
    const later = Array.from({ length: 5 }, () => board.read(doc));
    calls[0].resolve({ rev: 1 });
    await drain();
    assert.equal(calls.length, 2, 'one follow-up');
    assert.equal(doc.reading, true);
    calls[1].resolve({ rev: 2 });
    await Promise.all([first, ...later]);
    assert.equal(calls.length, 2);
    assert.equal(doc.data.rev, 2);
    assert.equal(doc.reading, false);
  });

  it('reads at once when none is pending, even after an answer', async () => {
    const { s } = store();
    const { load, calls } = loader();
    const board = request(Board, load, { mode: 'again' });
    const doc = s.doc('board', 'b');
    const a = board.read(doc);
    await drain();
    calls[0].resolve({ rev: 1 });
    await a;
    const b = board.read(doc);
    await drain();
    assert.equal(calls.length, 2);
    calls[1].resolve({ rev: 2 });
    await b;
    assert.equal(doc.data.rev, 2);
  });
});

describe('latest', () => {
  it('reads at once, aborts the older read, ignores its late answer, and its caller waits for the newest', async () => {
    const { s } = store();
    const { load, calls } = loader();
    const board = request(Board, load, { mode: 'latest' });
    const doc = s.doc('board', 'b');
    let older_done = false;
    const older = board.read(doc).then(() => { older_done = true; });
    await drain();
    const newer = board.read(doc);
    await drain();
    assert.equal(calls.length, 2);
    assert.ok(calls[0].signal.aborted);
    calls[0].resolve({ rev: 'old' }); // stale completion
    await drain();
    assert.equal(doc.data, undefined);
    assert.equal(older_done, false, 'the older caller waits for the newest read');
    calls[1].resolve({ rev: 'new' });
    await Promise.all([older, newer]);
    assert.equal(doc.data.rev, 'new');
  });

  it('ends a superseded attempt even when its load ignores the signal', async () => {
    const { s } = store();
    const never = [];
    const board = request(Board, (key, { signal }) => {
      never.push(signal);
      return never.length === 1 ? new Promise(() => {}) : Promise.resolve({ rev: never.length });
    }, { mode: 'latest' });
    const doc = s.doc('board', 'b');
    const older = board.read(doc);
    await drain();
    await board.read(doc);
    await older;
    assert.equal(doc.data.rev, 2);
  });

  it('is taken per call: an action asks the newest read of a doc its element joins', async () => {
    const { s } = store();
    const { load, calls } = loader();
    const board = request(Board, load);
    const doc = s.doc('board', 'b');
    const joined = board.read(doc);
    await drain();
    const action = board.read(doc, { mode: 'latest' });
    await drain();
    assert.equal(calls.length, 2);
    calls[1].resolve({ rev: 2 });
    await Promise.all([joined, action]);
    assert.equal(doc.data.rev, 2);
  });
});

describe('deadline, retry and errors', () => {
  it('fails an unanswered attempt as transient at its deadline and retries with backoff', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { s } = store();
    const { load, calls } = loader();
    const cpu = request(Cpu, load, { deadline: 500, retries: 2 });
    const doc = s.doc('cpu', 'c');
    let done = false;
    const read = cpu.read(doc).then(() => { done = true; });
    await drain();
    assert.equal(calls.length, 1);
    t.mock.timers.tick(500);
    await drain();
    assert.ok(calls[0].signal.aborted);
    assert.equal(doc.error, null, 'no error while a retry is due');
    t.mock.timers.tick(RETRY_MS - 1);
    await drain();
    assert.equal(calls.length, 1);
    t.mock.timers.tick(1);
    await drain();
    assert.equal(calls.length, 2, 'first retry after RETRY_MS');
    t.mock.timers.tick(500);
    await drain();
    t.mock.timers.tick(2 * RETRY_MS);
    await drain();
    assert.equal(calls.length, 3, 'second retry after twice that');
    t.mock.timers.tick(500);
    await drain();
    await read;
    assert.ok(done);
    assert.equal(calls.length, 3);
    assert.deepEqual({ ...doc.error }, { class: 'transient', why: 'no answer in 1 s' });
    assert.equal(doc.reading, false);
    assert.equal(state(doc), 'unavailable');
    t.mock.timers.runAll();
  });

  it('a retry that answers lands the data', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { s } = store();
    const { load, calls } = loader();
    const cpu = request(Cpu, load);
    const doc = s.doc('cpu', 'c');
    const read = cpu.read(doc);
    await drain();
    calls[0].reject({ class: 'transient', why: 'busy' });
    await drain();
    t.mock.timers.tick(RETRY_MS);
    await drain();
    calls[1].resolve({ pct: 12 });
    await read;
    assert.equal(doc.data.pct, 12);
    assert.equal(doc.error, null);
    t.mock.timers.runAll();
  });

  it('does not retry a non-transient error and calls an unclassified throw internal', async () => {
    const { s } = store();
    const { load, calls } = loader();
    const cpu = request(Cpu, load);
    const denied = s.doc('cpu', 'd');
    const broken = s.doc('cpu', 'x');
    const a = cpu.read(denied);
    const b = cpu.read(broken);
    await drain();
    calls[0].reject({ class: 'denied', why: 'not yours' });
    calls[1].reject(new TypeError('oops'));
    await Promise.all([a, b]);
    assert.equal(calls.length, 2);
    assert.deepEqual({ ...denied.error }, { class: 'denied', why: 'not yours' });
    assert.deepEqual({ ...broken.error }, { class: 'internal', why: 'oops' });
  });

  it('keeps held data on a later failure, which makes it stale until the next answer', async () => {
    const { s } = store();
    const { load, calls } = loader();
    const cpu = request(Cpu, load, { mode: 'again', retries: 0 });
    const doc = s.doc('cpu', 'c');
    let read = cpu.read(doc);
    await drain();
    calls[0].resolve({ pct: 1 });
    await read;
    assert.equal(doc.stale, false);
    read = cpu.read(doc);
    await drain();
    calls[1].reject({ class: 'transient', why: 'down' });
    await read;
    assert.equal(doc.data.pct, 1);
    assert.equal(doc.stale, true);
    read = cpu.read(doc);
    await drain();
    calls[2].resolve({ pct: 2 });
    await read;
    assert.equal(doc.stale, false);
    assert.equal(doc.error, null);
  });

  it('refuses an unknown mode and a doc of another kind', () => {
    const { s } = store();
    const quota = request(Quota, () => null);
    assert.deepEqual(MODES, ['join', 'again', 'latest']);
    assert.throws(() => request(Quota, () => null, { mode: 'eager' }), /unknown read mode/);
    assert.throws(() => quota.read(s.doc('quota', 'q'), { mode: 'soon' }), /unknown read mode/);
    assert.throws(() => quota.read(s.doc('board', 'b')), /cannot read board#b/);
    assert.equal(READ_DEADLINE_MS, 30_000);
  });
});

describe('a request-fed doc', () => {
  it('is never subscribed through the link, and its state follows the read, not the link', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { s, subs } = store();
    const { load, calls } = loader();
    const quota = request(Quota, load);
    const doc = s.doc('quota', 'q');
    assert.deepEqual(subs, []);
    assert.equal(state(doc), 'initiating');
    const read = quota.read(doc);
    await drain();
    assert.equal(doc.reading, true);
    assert.equal(state(doc), 'loading');
    assert.equal(world.withoutRecording(() => doc.shown_state), 'initiating', 'loading shows after the one delay');
    t.mock.timers.tick(UPDATING_AFTER_MS);
    assert.equal(world.withoutRecording(() => doc.shown_state), 'loading');
    calls[0].resolve({ limit: 1, used: 0 });
    await read;
    assert.equal(state(doc), 'normal');
    assert.equal(doc.live, true);
    t.mock.timers.runAll();
    assert.deepEqual(subs, []);
    assert.equal(s.doc('quota', 'q'), doc, 'not released');
  });

  it('keeps computed values synchronous: undefined until the read lands, never a promise', async () => {
    const { s } = store();
    const { load, calls } = loader();
    const quota = request(Quota, load);
    const doc = s.doc('quota', 'q');
    const read = quota.read(doc);
    assert.equal(doc.left, undefined);
    await drain();
    calls[0].resolve({ limit: 5, used: 2 });
    await read;
    assert.equal(doc.left, 3);
  });

  it('may be read from inside a draw under the development guard: its writes land outside the draw', async () => {
    configure({ development: true });
    try {
      const { s } = store();
      const { load, calls } = loader();
      const quota = request(Quota, load);
      const doc = s.doc('quota', 'q');
      const host = { localName: 'x', setAttribute() {}, removeAttribute() {} };
      const drawn = [];
      const handle = track(host, () => {
        quota.read(doc);
        drawn.push(doc.left);
      });
      await drain();
      assert.equal(handle.error, null);
      assert.equal(calls.length, 1, 'the join asked on every draw reads once');
      calls[0].resolve({ limit: 4, used: 1 });
      await settled();
      assert.equal(handle.error, null);
      assert.equal(drawn.at(-1), 3);
      assert.equal(calls.length, 1);
      handle.disconnect();
    } finally {
      configure({ development: false });
    }
  });
});

describe('active', () => {
  it('defaults to inactive (shown === false)', () => {
    assert.equal(active().shown, false);
    assert.equal(active(false).shown, false);
    assert.equal(active(true).shown, true);
  });

  it('holds reads while hidden and runs each owed doc once, with the strongest mode, when shown', async () => {
    const { s } = store();
    const { load, calls } = loader();
    const board = request(Board, load);
    const panel = active(true);
    const a = s.doc('board', 'a');
    const b = s.doc('board', 'b');
    const first = board.read(a, { active: panel });
    await drain();
    calls[0].resolve({ n: 'a0' });
    await first;
    panel.hide();
    await board.read(a, { active: panel });
    await board.read(a, { active: panel, mode: 'again' });
    await board.read(a, { active: panel }); // a weaker ask keeps the stronger mode
    await board.read(b, { active: panel });
    await drain();
    assert.equal(calls.length, 1, 'nothing read while hidden');
    assert.equal(panel.owed, 2);
    const shown = panel.show();
    await drain();
    assert.equal(calls.length, 3, 'the answered doc is read again: its owed mode is again, not join');
    assert.equal(panel.owed, 0);
    calls[1].resolve({ n: 'a1' });
    calls[2].resolve({ n: 'b' });
    await shown;
    assert.equal(a.data.n, 'a1');
    assert.equal(b.data.n, 'b');
    await board.read(a, { active: panel });
    assert.equal(calls.length, 3, 'shown: a join of an answered doc reads nothing');
  });

  it('pauses a track host wired to it, leaves a bare track host alone, and show() awaits wake-up draw reads', async () => {
    const { s } = store();
    const { load, calls } = loader();
    const board = request(Board, load);
    const panel = active(true);
    const doc = s.doc('board', 'b');
    const second = s.doc('board', 'c');
    const read = board.read(doc, { active: panel });
    await drain();
    calls[0].resolve({ rev: 1 });
    await read;
    const bare_drawn = [];
    const gated_drawn = [];
    let read_second = false;
    const bare = track({ localName: 'x', setAttribute() {}, removeAttribute() {} }, () => bare_drawn.push(doc.data.rev));
    const gated = track({ localName: 'y', setAttribute() {}, removeAttribute() {} }, () => {
      if (read_second) board.read(second, { active: panel });
      gated_drawn.push([doc.data.rev, second.data?.rev ?? null]);
    }, { active: panel });
    await settled();
    panel.hide();
    s.apply(doc, { data: { rev: 2 } }); // a change pushed while hidden
    await settled();
    assert.deepEqual(bare_drawn, [1, 2], 'a bare track host without { active } keeps drawing');
    assert.deepEqual(gated_drawn, [[1, null]], 'a gated track host pauses while hidden');
    await board.read(doc, { active: panel, mode: 'again' });
    await drain();
    assert.equal(calls.length, 1, 'its read is held');

    read_second = true;
    let settled_show = false;
    const showing = panel.show().then(() => { settled_show = true; });
    await drain();
    assert.equal(calls.length, 3, 'show() runs both the owed read and the read started by the waking draw');
    assert.equal(settled_show, false);
    calls[1].resolve({ rev: 3 });
    await drain();
    assert.equal(settled_show, false, 'still waiting on the draw-triggered read');
    calls[2].resolve({ rev: 10 });
    await showing;
    await settled();
    assert.equal(settled_show, true);
    assert.deepEqual(gated_drawn.at(-1), [3, 10]);
    bare.disconnect();
    gated.disconnect();
  });

  it('chains under a parent handle, awaits child wake-up reads, and detaches on dispose()', async () => {
    const { s } = store();
    const { load, calls } = loader();
    const board = request(Board, load);
    const repo = active();
    const tab = active(true, { parent: repo });
    const other = active(false, { parent: repo });
    const doc_a = s.doc('board', 'p1');
    const doc_b = s.doc('board', 'p2');
    assert.deepEqual([repo.shown, tab.shown, other.shown], [false, false, false]);

    const seen_a = [];
    const seen_b = [];
    const ha = track({ localName: 'a', setAttribute() {}, removeAttribute() {} }, () => {
      board.read(doc_a, { active: tab });
      seen_a.push(doc_a.data?.v ?? null);
    }, { active: tab });
    const hb = track({ localName: 'b', setAttribute() {}, removeAttribute() {} }, () => {
      board.read(doc_b, { active: other });
      seen_b.push(doc_b.data?.v ?? null);
    }, { active: other });
    await settled();
    assert.deepEqual([seen_a, seen_b, calls.length], [[], [], 0], 'inactive parent blocks active child');

    // Calling show() on a child while parent is hidden records intent without waking yet.
    await other.show();
    assert.deepEqual([other.shown, seen_b, calls.length], [false, [], 0]);
    other.hide();

    // Showing the parent wakes only the child whose own state is true and awaits its read.
    let done = false;
    const waking = repo.show().then(() => { done = true; });
    await drain();
    assert.deepEqual([repo.shown, tab.shown, other.shown], [true, true, false]);
    assert.equal(calls.length, 1);
    assert.equal(done, false);
    calls[0].resolve({ v: 'loaded' });
    await waking;
    await settled();
    assert.equal(done, true);
    assert.deepEqual(seen_a, [null, 'loaded']);
    assert.deepEqual(seen_b, []);

    // Hiding the parent pauses the child too.
    repo.hide();
    assert.equal(tab.shown, false);
    assert.equal(ha.active, false);
    s.apply(doc_a, { data: { v: 'quiet' } });
    await settled();
    assert.deepEqual(seen_a, [null, 'loaded'], 'child stays paused while parent is hidden');

    // dispose() detaches the child from the parent.
    tab.dispose();
    await repo.show();
    await settled();
    assert.deepEqual(seen_a, [null, 'loaded'], 'disposed child no longer wakes with parent');

    other.dispose();
    ha.disconnect();
    hb.disconnect();
  });
});

describe('a host decides when a read is tried again', () => {
  const busy = { class: 'transient', why: 'busy' };

  it('holds a transient retry with no timer until wake, which makes it once', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { s } = store();
    const { load, calls } = loader();
    const seen = [];
    const cpu = request(Cpu, load, { wait: (asked) => { seen.push(asked); return null; } });
    const doc = s.doc('cpu', 'c');
    const read = cpu.read(doc);
    await drain();
    calls[0].reject(busy);
    await drain();
    t.mock.timers.runAll();
    await drain();
    assert.equal(calls.length, 1, 'no timer retries a held read');
    assert.equal(doc.reading, true);
    assert.deepEqual(seen.map(({ what, attempt, error }) => ({ what, attempt, why: error.why })),
      [{ what: 'read', attempt: 1, why: 'busy' }]);
    wake();
    wake();
    await drain();
    assert.equal(calls.length, 2, 'repeated wakes make one attempt');
    calls[1].resolve({ pct: 3 });
    await read;
    assert.equal(doc.data.pct, 3);
    assert.equal(doc.error, null);
  });

  it('wake makes a timed retry early', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { s } = store();
    const { load, calls } = loader();
    const cpu = request(Cpu, load);
    const doc = s.doc('cpu', 'c');
    cpu.read(doc);
    await drain();
    calls[0].reject(busy);
    await drain();
    wake();
    await drain();
    assert.equal(calls.length, 2);
    t.mock.timers.tick(RETRY_MS);
    await drain();
    assert.equal(calls.length, 2, 'its timer was cleared');
    calls[1].resolve({ pct: 1 });
    await drain();
  });

  it('cancel ends a held wait: its callers go and wake reads nothing', async () => {
    const { s } = store();
    const { load, calls } = loader();
    const cpu = request(Cpu, load, { wait: on_wake });
    const doc = s.doc('cpu', 'c');
    const read = cpu.read(doc);
    await drain();
    calls[0].reject(busy);
    await drain();
    cpu.cancel(doc);
    await read;
    assert.equal(doc.reading, false);
    wake();
    await drain();
    assert.equal(calls.length, 1);
  });

  it('a latest read supersedes a held one, and its callers wait for the newest', async () => {
    const { s } = store();
    const { load, calls } = loader();
    const cpu = request(Cpu, load, { wait: on_wake });
    const doc = s.doc('cpu', 'c');
    let done = false;
    const first = cpu.read(doc).then(() => { done = true; });
    await drain();
    calls[0].reject(busy);
    await drain();
    cpu.read(doc, { mode: 'latest' });
    await drain();
    assert.equal(calls.length, 2);
    assert.equal(done, false);
    calls[1].resolve({ pct: 9 });
    await first;
    assert.equal(doc.data.pct, 9);
    wake();
    await drain();
    assert.equal(calls.length, 2, 'the superseded retry is not made');
  });

  it('backoff keeps the old timing and refuses a wait that is no function', () => {
    const wait = backoff();
    assert.deepEqual([1, 2, 3].map((attempt) => wait({ what: 'read', attempt })), [RETRY_MS, 2 * RETRY_MS, 4 * RETRY_MS]);
    assert.equal(backoff({ retry_ms: 10 })({ attempt: 2 }), 20);
    assert.throws(() => request(Cpu, () => null, { wait: 0 }), /wait is not a function/);
  });
});
