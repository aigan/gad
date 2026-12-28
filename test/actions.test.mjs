// @tt-exercises gad/actions.mjs
// Local actions through `doc.action` write a job at once and
// send the method with the doc's version. An action is sent at once, and the
// queued ones on a doc (`save()`, `{queue: true}`) wait in order;
// dry runs are their caller's; the interim settling (answer, then the next
// applied version; no change; a late job past the deadline); action errors; `save` of `doc_new`;
// and `can_act` with the derived lock. Every method answer is a deferred the
// test settles, so each async step is controlled.
import assert from 'node:assert/strict';
import { describe, it, afterEach } from 'node:test';
import { format } from 'node:util';
import { world, detached } from '../gad/engine.mjs';
import { Doc, ACTION_DEADLINE_MS, gad_error, can_act } from '../gad/doc.mjs';
import { Store } from '../gad/store.mjs';

class Session extends Doc { static kind = 'session'; }
class Paid extends Doc { static kind = 'paid'; get kind_lock() { return this.data?.paid ? 'already paid' : ''; } }
class Tree extends Doc {
  static kind = 'tree';
  static relations = { repo: { kind: 'repo', ancestor: true } };
}
class Repo extends Doc { static kind = 'repo'; }
class File extends Doc {
  static kind = 'file';
  static relations = { tree: { kind: 'tree', ancestor: true }, viewer: { kind: 'session' } };
}
class Note extends Doc { static kind = 'note'; }
class Pane extends Doc { static kind = 'pane'; }

// A source whose every method call waits until the test answers or fails it.
function source() {
  const calls = [];
  const reads = [];
  return {
    calls,
    reads,
    sub() {},
    unsub() {},
    method(doc, name, params, { version, signal }) {
      return new Promise((resolve, reject) => { calls.push({ doc, name, params, version, signal, resolve, reject }); });
    },
    read(doc) { reads.push(doc.id); },
  };
}

const holds = [];
const sources = [];
function setup() {
  const src = source();
  sources.push(src);
  const s = new Store({ agent: 'me', source: src }).register(Session, Paid, Tree, Repo, File, Note, Pane);
  s.net.link = 'up';
  return { s, src };
}

// A live doc with data, kept observed so the release check leaves it subscribed.
function live(s, kind, key, data = { n: 1 }, ver_g = 1) {
  const doc = s.doc(kind, key);
  holds.push(detached(() => { void doc.doc_db; }));
  s.apply(doc, { data, version: { ver_base: 1, ver_g } });
  s.set_facts(doc, { subscribed: true, live: true });
  return doc;
}

async function drain() { for (let i = 0; i < 20; i++) await null; }

// Answer every action a test left open, queued ones included, so no deadline outlives it.
afterEach(async () => {
  for (const src of sources.splice(0)) {
    for (let done = 0; done < src.calls.length;) {
      for (; done < src.calls.length; done++) src.calls[done].resolve({ versions: [] });
      await drain();
    }
  }
  for (const h of holds.splice(0)) h.dispose();
});
const read = (fn) => world.withoutRecording(fn);
const jobs = (doc) => read(() => Object.values(doc.jobs));

describe('doc.action records a job at once', () => {
  it('refuses cyclic params without a job, then shows updating and sends shared values with the version', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'a', { n: 1 }, 7);
    const params = {};
    params.self = params;
    await assert.rejects(doc.action('rename', params), { name: 'TypeError', message: /action rename: params: .*cyclic/ });
    assert.equal(jobs(doc).length, 0);

    const shared = { name: 'x' };
    const done = doc.action('rename', { a: shared, b: [shared] }, { label: 'Rename' });
    assert.equal(jobs(doc).length, 1);
    assert.equal(jobs(doc)[0].kind, 'update');
    assert.equal(jobs(doc)[0].label, 'Rename');
    assert.equal(read(() => doc.state), 'updating');
    assert.equal(read(() => doc.shown_state), 'updating');
    await drain();
    assert.equal(src.calls.length, 1);
    assert.deepEqual(src.calls[0].params, { a: { name: 'x' }, b: [{ name: 'x' }] });
    assert.deepEqual(src.calls[0].version, { ver_base: 1, ver_g: 7 });
    assert.equal(typeof jobs(doc)[0].deadline, 'number');
    src.calls[0].resolve({ result: 'ok', versions: [] });
    assert.equal(await done, 'ok');
  });

  it('writes a delete job for the delete action and shows deleting', () => {
    const { s } = setup();
    const doc = live(s, 'session', 'b');
    doc.action('delete');
    assert.equal(jobs(doc)[0].kind, 'delete');
    assert.equal(read(() => doc.state), 'deleting');
  });

  it('writes a delete job for an action of another name with kind delete, which locks the doc and those below it', () => {
    const { s } = setup();
    const repo = live(s, 'repo', 'k');
    const tree = live(s, 'tree', 'k', { repo: 'k' });
    repo.action('close', {}, { kind: 'delete' });
    assert.equal(jobs(repo)[0].kind, 'delete');
    assert.equal(read(() => repo.state), 'deleting');
    assert.equal(read(() => can_act(repo)), 'it is being deleted');
    assert.equal(read(() => can_act(tree)), 'its repo k is being deleted');
  });

  it('keeps a staged doc_new apart from the shown doc_db until the job settles', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'c', { title: 'old' });
    doc.stage({ title: 'new' });
    const saved = doc.save();
    await drain();
    assert.deepEqual(src.calls[0].params, { title: 'new' });
    assert.equal(src.calls[0].name, 'set');
    assert.equal(read(() => doc.data.title), 'old');
    assert.equal(read(() => doc.doc_new.title), 'new');
    src.calls[0].resolve({ versions: [{ owner: 'r', ver_base: 1, ver_g: 2 }] });
    await drain();
    assert.equal(read(() => doc.doc_new.title), 'new', 'still staged until the read lands');
    s.apply(doc, { data: { title: 'new' }, version: { ver_base: 1, ver_g: 2 }, by: 'me' });
    await saved;
    assert.equal(read(() => doc.doc_new), undefined);
    assert.equal(read(() => doc.data.title), 'new');
  });

  it('stages only the edited fields, and saves with the version the tab accepted', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'e', { a: 0, b: 0 });
    doc.stage({ a: 1 });
    s.apply(doc, { data: { a: 0, b: 5 }, version: { ver_base: 1, ver_g: 2 }, by: 'other' });
    doc.save().catch(() => {});
    await drain();
    assert.deepEqual(src.calls[0].params, { a: 1 });
    assert.deepEqual(src.calls[0].version, { ver_base: 1, ver_g: 1 });
    src.calls[0].reject({ class: 'denied', why: 'stale version' });
    await drain();
    doc.acknowledge();
    doc.save();
    await drain();
    assert.deepEqual(src.calls[1].version, { ver_base: 1, ver_g: 2 });
  });

  it('refuses a save with nothing staged, writing no job', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'unstaged');
    await assert.rejects(doc.save(), /nothing staged to save/);
    await drain();
    assert.equal(jobs(doc).length, 0);
    assert.equal(src.calls.length, 0);
  });

  it('keeps a change staged while the save was in flight', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'mid-flight', { title: 'a' });
    doc.stage({ title: 'b' });
    const saved = doc.save();
    doc.stage({ title: 'c' });
    await drain();
    src.calls[0].resolve({ versions: [] });
    await saved;
    assert.equal(read(() => doc.doc_new.title), 'c');
  });

  it('keeps doc_new after a failed save, for a retry', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'd', { title: 'old' });
    doc.stage({ title: 'new' });
    const saved = doc.save();
    await drain();
    src.calls[0].reject({ class: 'denied', why: 'stale version' });
    await assert.rejects(saved, (e) => e.class === 'denied' && e.from === 'action');
    assert.equal(read(() => doc.doc_new.title), 'new');
    assert.equal(read(() => can_act(doc)), '');
  });
});

describe('an action is sent at once, beside one still pending', () => {
  it('sends a second independent action on the doc before the first is answered', async () => {
    const { s, src } = setup();
    const doc = live(s, 'pane', 'p', { n: 1 }, 3);
    const start = doc.action('herdr-start');
    const shell = doc.action('herdr-shell');
    await drain();
    assert.deepEqual(src.calls.map((c) => c.name), ['herdr-start', 'herdr-shell'], 'both reach the source while the first is held');
    assert.deepEqual(src.calls[1].version, { ver_base: 1, ver_g: 3 });
    assert.equal(jobs(doc).length, 2);
    src.calls[1].resolve({ result: 'shell', versions: [] });
    assert.equal(await shell, 'shell');
    assert.equal(jobs(doc).length, 1, 'the slow one is still pending');
    src.calls[0].resolve({ result: 'started', versions: [] });
    assert.equal(await start, 'started');
  });

  it('does not hold a queued action behind an earlier independent one', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'mix', { title: 'a' });
    doc.action('slow');
    doc.stage({ title: 'b' });
    doc.save();
    await drain();
    assert.deepEqual(src.calls.map((c) => c.name), ['slow', 'set']);
  });
});

describe('an action error stays until a later action succeeds', () => {
  const version = { ver_base: 1, ver_g: 2 };

  it('is not cleared by an older action settling after the newer one failed', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'order');
    const older = doc.action('inc');
    const newer = doc.action('set');
    await drain();
    src.calls[0].resolve({ versions: [{ owner: 'r', ...version }] });
    await drain();
    src.calls[1].reject({ class: 'denied', why: 'no' });
    await assert.rejects(newer);
    s.apply(doc, { data: { n: 2 }, version, by: 'me' });
    await older;
    assert.equal(read(() => doc.error?.why), 'no');

    const later = doc.action('inc');
    await drain();
    src.calls[2].resolve({ versions: [] });
    await later;
    assert.equal(read(() => doc.error), null);
  });

  it('keeps the error when the middle action succeeds after reversed or equal failures', async () => {
    for (const failures of [[[2, 'last'], [0, 'first']], [[0, 'no'], [2, 'no']]]) {
      const { s, src } = setup();
      const doc = live(s, 'session', 'order');
      const jobs = ['a', 'b', 'c'].map((name) => doc.action(name));
      await drain();
      for (const [index, why] of failures) {
        src.calls[index].reject({ class: 'denied', why });
        await assert.rejects(jobs[index]);
      }
      src.calls[1].resolve({ versions: [] });
      await jobs[1];
      assert.equal(read(() => doc.error?.why), failures[1][1], 'b was sent before c');
    }
  });

  it('is cleared by a queued action sent after the failure, though called before the failed one', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'order-queued');
    const first = doc.action('a', {}, { queue: true });
    const waiting = doc.action('b', {}, { queue: true });
    await drain();
    const failing = doc.action('c');
    await drain();
    src.calls[1].reject({ class: 'denied', why: 'no' });
    await assert.rejects(failing);
    src.calls[0].resolve({ versions: [] });
    await first;
    assert.equal(read(() => doc.error?.why), 'no', 'a was sent before the failure');
    await drain();
    src.calls[2].resolve({ versions: [] });
    await waiting;
    assert.equal(read(() => doc.error), null);
  });
});

describe('queued actions on one doc wait in order', () => {
  it('shows both as jobs and sends the second after the first settles, with the newer version', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'q', { n: 1 }, 1);
    const first = doc.action('inc', {}, { queue: true });
    const second = doc.action('inc', {}, { queue: true });
    assert.equal(jobs(doc).length, 2);
    await drain();
    assert.equal(src.calls.length, 1, 'the second waits');
    src.calls[0].resolve({ versions: [{ owner: 'r', ver_base: 1, ver_g: 2 }] });
    await drain();
    assert.equal(src.calls.length, 1);
    s.apply(doc, { data: { n: 2 }, version: { ver_base: 1, ver_g: 2 }, by: 'me' });
    await first;
    await drain();
    assert.equal(src.calls.length, 2);
    assert.deepEqual(src.calls[1].version, { ver_base: 1, ver_g: 2 });
    assert.equal(jobs(doc).length, 1);
    src.calls[1].resolve({ versions: [] });
    await second;
    assert.equal(jobs(doc).length, 0);
  });

  it('sends a second save after the first settles, with the version the first produced', { timeout: 450 }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { s, src } = setup();
    const doc = live(s, 'session', 'saves', { title: 'a' }, 4);
    doc.stage({ title: 'b' });
    const first = doc.save();
    doc.stage({ title: 'c' });
    const second = doc.save();
    await drain();
    assert.equal(src.calls.length, 1, 'the second save waits');
    assert.deepEqual(src.calls[0].version, { ver_base: 1, ver_g: 4 });
    src.calls[0].resolve({ versions: [{ owner: 'r', ver_base: 1, ver_g: 5 }] });
    await drain();
    assert.deepEqual(src.reads, [doc.id], 'the store requested the version after the answer');
    assert.equal(src.calls.length, 1, 'the second save still waits for that version');
    s.apply(doc, { data: { title: 'b' }, version: { ver_base: 1, ver_g: 5 }, by: 'me' });
    await first;
    await drain();
    assert.equal(src.calls.length, 2);
    assert.equal(read(() => doc.error), null);
    assert.equal(src.calls[1].params.title, 'c');
    assert.deepEqual(src.calls[1].version, { ver_base: 1, ver_g: 5 }, 'it carries the first save\'s version');
    src.calls[1].resolve({ versions: [] });
    await second;
  });

  it('holds a queued save while the doc is cached, then sends it with the confirmed version', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'resume', { title: 'a' }, 4);
    const first = doc.action('a', {}, { queue: true });
    doc.stage({ title: 'b' });
    const second = doc.save();
    await drain();
    s.set_facts(doc, { cached: true, live: false });
    src.calls[0].resolve({ versions: [] });
    await first;
    await drain();
    assert.equal(src.calls.length, 1, 'nothing goes out from cached data');
    assert.equal(jobs(doc)[0].deadline, null);
    s.apply(doc, { data: { title: 'a' }, version: { ver_base: 1, ver_g: 5 } });
    await drain();
    assert.deepEqual(src.calls[1].version, { ver_base: 1, ver_g: 5 });
    src.calls[1].resolve({ versions: [] });
    await second;
    assert.equal(read(() => doc.doc_new), undefined);
  });

  // A source writes a `transient` error only once it has given the read up.
  for (const [error_class, why] of [['transient', 'busy'], ['denied', 'no longer yours']]) {
    it(`fails a waiting save unsent when the source refuses the read as ${error_class}, keeping what is staged`, async () => {
      const { s, src } = setup();
      const doc = live(s, 'session', 'refused', { title: 'a' }, 4);
      doc.stage({ title: 'b' });
      const first = doc.action('a', {}, { queue: true });
      const second = doc.save();
      await drain();
      s.set_facts(doc, { cached: true, live: false });
      src.calls[0].resolve({ versions: [] });
      await first;
      assert.equal(jobs(doc).length, 1);
      s.set_facts(doc, { error: { class: error_class, why } });
      await assert.rejects(second, { class: error_class, why });
      assert.equal(src.calls.length, 1);
      assert.equal(jobs(doc).length, 0);
      assert.deepEqual(read(() => doc.doc_new), { title: 'b' });
    });
  }

  it('keeps a queued action waiting on a cached doc through another action\'s failure', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'other-fails');
    const first = doc.action('a', {}, { queue: true });
    const second = doc.action('b', {}, { queue: true });
    await drain();
    const other = doc.action('c');
    s.set_facts(doc, { cached: true, live: false });
    src.calls[0].resolve({ versions: [] });
    await first;
    src.calls[1].reject({ class: 'denied', why: 'not yours' });
    await assert.rejects(other, { class: 'denied' });
    await drain();
    assert.equal(jobs(doc).length, 1, 'the queued action still waits');
    s.set_facts(doc, { cached: false, live: true });
    await drain();
    assert.deepEqual(src.calls.map((c) => c.name), ['a', 'c', 'b']);
    src.calls[2].resolve({ versions: [] });
    await second;
  });

  it('fails a waiting action unsent as internal when the source throws on subscribing the doc again', async (t) => {
    const log = t.mock.method(console, 'error', () => {});
    const { s, src } = setup();
    const doc = live(s, 'session', 'sub-throws');
    const first = doc.action('a', {}, { queue: true });
    const second = doc.action('b', {}, { queue: true });
    await drain();
    holds.pop().dispose();
    assert.equal(s.evict(doc), true);
    src.sub = () => { throw new Error('sub failed'); };
    src.calls[0].resolve({ versions: [] });
    await first;
    const failure = { class: 'internal', why: 'sub failed', from: 'action' };
    await assert.rejects(second, failure);
    assert.deepEqual({ ...read(() => doc.error) }, failure);
    assert.equal(src.calls.length, 1);
    assert.equal(jobs(doc).length, 0);
    assert.match(format(...log.mock.calls[0].arguments), /session#sub-throws: action b failed: Error: sub failed/);
  });

  it('sends the next queued action after a failure too', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'qf');
    const first = doc.action('a', {}, { queue: true });
    const second = doc.action('b', {}, { queue: true });
    await drain();
    src.calls[0].reject(new Error('boom'));
    await assert.rejects(first, (e) => e.class === 'internal' && e.why === 'boom');
    await drain();
    assert.equal(src.calls[1].name, 'b');
    src.calls[1].resolve({ versions: [] });
    await second;
  });

  it('settles a failure with a thrown value that has no string conversion', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'qn');
    const first = doc.action('a', {}, { queue: true });
    const second = doc.action('b', {}, { queue: true });
    await drain();
    src.calls[0].reject(Object.create(null));
    await assert.rejects(first, (e) => e.class === 'internal' && e.from === 'action');
    await drain();
    assert.equal(src.calls[1].name, 'b');
    assert.equal(jobs(doc).length, 1);
    src.calls[1].resolve({ versions: [] });
    await second;
  });

  it('gives each dry run its own body, as no job and in no queue', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'dry');
    doc.action('move');
    const a = doc.action('move', { dry_run: true, to: 'x' });
    const b = doc.action('move', { dry_run: true, to: 'x' });
    assert.equal(jobs(doc).length, 1);
    await drain();
    assert.equal(src.calls.length, 3, 'dry runs are sent at once, each its own');
    const dry = src.calls.filter((c) => c.params.dry_run);
    assert.equal(dry.length, 2);
    dry[0].resolve({ result: { body: 'A' }, versions: [] });
    dry[1].resolve({ result: { body: 'B' }, versions: [] });
    assert.deepEqual(await a, { body: 'A' });
    assert.deepEqual(await b, { body: 'B' });
  });
});

describe('interim settling', () => {
  it('clears on the first version applied after the answer, never on one before it, and asks for it', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 's1', { n: 1 }, 1);
    let done = false;
    const action = doc.action('inc').then(() => { done = true; });
    await drain();
    s.apply(doc, { data: { n: 1, other: true }, version: { ver_base: 1, ver_g: 2 } });
    assert.equal(jobs(doc).length, 1, 'a version before the answer settles nothing');
    src.calls[0].resolve({ result: 'r', versions: [{ owner: 'r', ver_base: 1, ver_g: 3 }] });
    await drain();
    assert.deepEqual(src.reads, ['session#s1'], 'the store asks for the next version');
    assert.equal(jobs(doc).length, 1);
    assert.equal(done, false);
    s.apply(doc, { data: { n: 2 }, version: { ver_base: 1, ver_g: 3 } });
    assert.equal(jobs(doc).length, 0);
    await action;
    assert.equal(read(() => doc.state), 'normal');
  });

  it('clears the job and the updating state with the data, in one transaction', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 's2');
    doc.action('inc');
    await drain();
    src.calls[0].resolve({ versions: [{ owner: 'r', ver_base: 1, ver_g: 2 }] });
    await drain();
    const seen = [];
    const h = detached(() => { seen.push([doc.data.n, Object.keys(doc.jobs).length]); });
    s.apply(doc, { data: { n: 2 }, version: { ver_base: 1, ver_g: 2 }, by: 'me' });
    h.dispose();
    assert.deepEqual(seen, [[1, 1], [2, 0]]);
  });

  it('clears at once on an explicit no-change answer', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 's3');
    const done = doc.action('noop');
    await drain();
    src.calls[0].resolve({ result: 'same', versions: [] });
    assert.equal(await done, 'same');
    assert.equal(jobs(doc).length, 0);
    assert.deepEqual(src.reads, []);
  });

  it('keeps an unanswered action as a late job at its deadline, and settles it on the answer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { s, src } = setup();
    const doc = live(s, 'session', 'late');
    let outcome = 'pending';
    const done = doc.action('slow', {}, { queue: true });
    done.then(() => { outcome = 'resolved'; }, () => { outcome = 'rejected'; });
    doc.action('next', {}, { queue: true });
    await drain();
    assert.equal(jobs(doc)[0].late, undefined);
    t.mock.timers.tick(ACTION_DEADLINE_MS);
    await drain();
    assert.equal(outcome, 'pending', 'it may still run: nothing settles it');
    assert.equal(jobs(doc).length, 2);
    assert.equal(jobs(doc)[0].late, true);
    assert.equal(read(() => doc.error), null, 'no error, so nothing to retry');
    assert.equal(read(() => doc.state), 'updating');
    assert.equal(src.calls[0].signal, undefined, 'nothing aborts it');
    assert.equal(src.calls.length, 1, 'the action queued behind it is not sent');
    t.mock.timers.tick(10 * ACTION_DEADLINE_MS);
    await drain();
    assert.equal(outcome, 'pending');
    src.calls[0].resolve({ result: 'ran', versions: [] });
    assert.equal(await done, 'ran');
    await drain();
    assert.equal(jobs(doc).length, 1, 'only the queued action is left');
    assert.equal(src.calls.length, 2, 'and it is sent now');
    assert.equal(read(() => doc.error), null);
  });

  it('settles a late action on the first version applied after its late answer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { s, src } = setup();
    const doc = live(s, 'session', 'late-change');
    const done = doc.action('slow', {}, { deadline: 5000 });
    await drain();
    t.mock.timers.tick(5000);
    src.calls[0].resolve({ result: 'ran', versions: [{ owner: 'r', ver_base: 1, ver_g: 2 }] });
    await drain();
    assert.equal(jobs(doc).length, 1);
    s.apply(doc, { data: { n: 2 }, version: { ver_base: 1, ver_g: 2 } });
    assert.equal(await done, 'ran');
    assert.equal(jobs(doc).length, 0);
    assert.equal(read(() => doc.error), null);
  });

  it('reports a late answer whose change is never read, one deadline after the answer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { s, src } = setup();
    const doc = live(s, 'session', 'late-unseen');
    const done = doc.action('slow', {}, { deadline: 5000 });
    await drain();
    t.mock.timers.tick(8000);
    src.calls[0].resolve({ result: 'ran', versions: [{ owner: 'r', ver_base: 1, ver_g: 2 }] });
    await drain();
    t.mock.timers.tick(4999);
    assert.equal(jobs(doc).length, 1);
    t.mock.timers.tick(1);
    assert.equal(await done, 'ran', 'the action ran');
    assert.equal(jobs(doc).length, 0);
    assert.match(read(() => doc.error.why), /change not seen in 5 s/);
  });

  it('reports an answered action whose change was never read, at its own deadline', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { s, src } = setup();
    const doc = live(s, 'session', 'unseen');
    const done = doc.action('inc', {}, { deadline: 5000 });
    await drain();
    src.calls[0].resolve({ result: 'ran', versions: [{ owner: 'r', ver_base: 1, ver_g: 2 }] });
    await drain();
    t.mock.timers.tick(4999);
    assert.equal(jobs(doc).length, 1);
    t.mock.timers.tick(1);
    assert.equal(await done, 'ran', 'the action ran');
    assert.equal(jobs(doc).length, 0);
    assert.match(read(() => doc.error.why), /change not seen in 5 s/);
  });

  it('waits out a deadline longer than one timer takes, for an action and a dry run', async (t) => {
    const delays = [];
    const real = globalThis.setTimeout;
    const { s, src } = setup();
    const doc = live(s, 'session', 'endless');
    t.mock.method(globalThis, 'setTimeout', (fn, ms) => { delays.push(ms); return real(fn, ms); });
    const done = doc.action('slow', {}, { deadline: Infinity });
    const dry = doc.action('slow', { dry_run: true }, { deadline: Infinity });
    await drain();
    assert.equal(delays.length, 2);
    assert.ok(delays.every((ms) => ms <= 2 ** 31 - 1));
    for (const call of src.calls) call.resolve({ result: 'ran', versions: [] });
    assert.deepEqual(await Promise.all([done, dry]), ['ran', 'ran']);
  });

  it('rejects a dry run its method refuses as an action error, leaving the doc as it was', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'dry-refused');
    const dry = doc.action('check', { dry_run: true });
    await drain();
    src.calls[0].reject({ class: 'denied', why: 'no' });
    await assert.rejects(dry, (e) => e.class === 'denied' && e.why === 'no' && e.from === 'action');
    assert.equal(jobs(doc).length, 0);
    assert.equal(read(() => doc.error), null);
  });

  it('normalizes a malformed action error from a dry run method', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'dry-malformed-error');
    const dry = doc.action('check', { dry_run: true });
    await drain();
    src.calls[0].reject({ from: 'action', why: 42 });
    await assert.rejects(dry, { class: 'internal', why: '[object Object]', from: 'action' });
  });

  it('fails a dry run as transient at its deadline, though its method rejects on the signal', async () => {
    const { s } = setup();
    const doc = live(s, 'session', 'dry-late');
    let sent;
    const via = (d, n, p, { signal }) => new Promise((_, reject) => {
      sent = signal;
      signal.addEventListener('abort', () => reject(signal.reason));
    });
    await assert.rejects(doc.action('check', { dry_run: true }, { deadline: 5, via }),
      (e) => e.class === 'transient' && /no answer in/.test(e.why));
    assert.equal(sent.aborted, true, 'the method\'s request is aborted');
  });
});

describe('action failure', () => {
  it('rejects the action and clears its job when via answers with a malformed version', async () => {
    const { s } = setup();
    const doc = live(s, 'session', 'bad-version');
    const via = async () => ({ versions: [null] });
    await assert.rejects(doc.action('set', {}, { via, deadline: 100 }), { class: 'internal', from: 'action' });
    assert.equal(jobs(doc).length, 0);
    assert.equal(read(() => doc.error.class), 'internal');
  });

  for (const hook of ['settled', 'read']) {
    it(`rejects the action and clears its job when the source's ${hook} throws on the answer`, async () => {
      const { s, src } = setup();
      const doc = live(s, 'session', hook);
      src[hook] = () => { throw new Error(`${hook} failed`); };
      const done = doc.action('set', {}, { deadline: 100 });
      src.calls[0].resolve({ versions: [{ owner: 'r', ver_base: 1, ver_g: 2 }] });
      await assert.rejects(done, { class: 'internal', why: `${hook} failed`, from: 'action' });
      assert.equal(jobs(doc).length, 0);
      assert.equal(read(() => doc.error.why), `${hook} failed`);
    });
  }

  it('clears the job and keeps an action error that is not stale and allows a retry', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'f');
    const done = doc.action('set', { x: 1 });
    await drain();
    src.calls[0].reject({ class: 'transient', why: 'busy' });
    await assert.rejects(done, (e) => e.class === 'transient' && e.why === 'busy');
    assert.equal(jobs(doc).length, 0);
    assert.equal(read(() => doc.error.from), 'action');
    assert.equal(read(() => doc.stale), false);
    assert.equal(read(() => doc.state), 'normal');
    const retry = doc.action('set', { x: 1 });
    await drain();
    src.calls[1].resolve({ versions: [] });
    await retry;
    assert.equal(read(() => doc.error), null, 'success clears the action error');
  });

  it('keeps a read error the source wrote while the action was in flight', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'f-gone');
    const done = doc.action('set', { x: 1 });
    await drain();
    s.set_facts(doc, { error: gad_error('not_found', 'gone') });
    src.calls[0].reject({ class: 'transient', why: 'busy' });
    await assert.rejects(done, (e) => e.why === 'busy');
    assert.deepEqual(read(() => [doc.error.why, doc.state]), ['gone', 'missing']);
  });

  it('keeps a read error the source wrote while an action that succeeds was in flight', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'f-gone-ok');
    const done = doc.action('set', { x: 1 });
    await drain();
    s.set_facts(doc, { error: gad_error('not_found', 'gone') });
    src.calls[0].resolve({ result: 'ok', versions: [] });
    assert.equal(await done, 'ok');
    assert.equal(jobs(doc).length, 0);
    assert.deepEqual(read(() => [doc.error?.why, doc.state]), ['gone', 'missing']);
  });

  it('turns an unclassed throw into an internal action error', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'f2');
    const done = doc.action('x');
    await drain();
    src.calls[0].reject(new TypeError('bad'));
    await assert.rejects(done, (e) => e.class === 'internal' && e.why === 'bad');
  });

  it('logs an unclassed throw with its doc and action, and not a classed one', async (t) => {
    const log = t.mock.method(console, 'error', () => {});
    const { s } = setup();
    const doc = live(s, 'session', 'caf%c3%a9');
    const thrown = new TypeError('bad');
    await assert.rejects(doc.action('x', {}, { via: () => { throw thrown; } }));
    await assert.rejects(doc.action('x', { dry_run: true }, { via: () => { throw thrown; } }));
    await assert.rejects(doc.action('x', {}, { via: () => Promise.reject({ class: 'denied' }) }));
    assert.equal(log.mock.calls.length, 2);
    for (const call of log.mock.calls) {
      const printed = format(...call.arguments);
      assert.ok(printed.includes('session#caf%c3%a9: action x'), printed);
      assert.ok(printed.includes('TypeError: bad'), printed);
    }
  });

  it('fails the action, and keeps no job, when the method throws before it answers', async () => {
    const { s } = setup();
    const doc = live(s, 'session', 'f4');
    const via = () => { throw new Error('no socket'); };
    await assert.rejects(doc.action('x', {}, { via }), { class: 'internal', why: 'no socket' });
    await assert.rejects(doc.action('x', { dry_run: true }, { via }), { class: 'internal', why: 'no socket' });
    assert.equal(jobs(doc).length, 0);
  });

  it('refuses an action on a source with no method', async () => {
    const s = new Store({ source: { sub() {}, unsub() {} } }).register(Session);
    s.net.link = 'up';
    const doc = live(s, 'session', 'f5');
    await assert.rejects(doc.action('move'), { message: 'session#f5: the source has no method path for action move' });
    assert.equal(jobs(doc).length, 0);
  });
});

describe('an action failure that names no class or no why', () => {
  it('is internal with the thrown value as its why, or keeps its class with its message, else the class, as its why', async () => {
    const { s } = setup();
    const doc = live(s, 'session', 'odd-throws');
    const classed = Object.assign(new Error('stale write'), { class: 'denied' });
    for (const [thrown, error_class, why] of [[null, 'internal', 'null'], ['x', 'internal', 'x'],
      [Object.assign(new Error(), { message: 42 }), 'internal', '42'],
      [classed, 'denied', 'stale write'], [{ class: 'denied' }, 'denied', 'denied'],
      [{ class: 'denied', why: 42, message: 'no' }, 'denied', 'no'], [{ class: 'denied', why: {}, message: 7 }, 'denied', 'denied']]) {
      await assert.rejects(doc.action('set', {}, { via: () => Promise.reject(thrown) }),
        (e) => e.class === error_class && e.why === why && e.from === 'action');
      assert.equal(jobs(doc).length, 0);
    }
  });
});

describe('can_act', () => {
  it('is empty for a live, read, unlocked doc, and for several', () => {
    const { s } = setup();
    assert.equal(read(() => can_act(live(s, 'session', 'ok1'), live(s, 'session', 'ok2'))), '');
  });

  it('gives a reason for each fact that stops an action', () => {
    const { s } = setup();
    const unread = s.doc('session', 'unread');
    assert.match(can_act(unread), /not read yet/);

    const cached = live(s, 'session', 'cached');
    s.apply(cached, { data: { n: 1 }, cached: true });
    assert.match(can_act(cached), /from memory/);

    const dead = live(s, 'session', 'dead');
    s.set_facts(dead, { live: false });
    assert.match(can_act(dead), /not live/);

    const failed = live(s, 'session', 'failed');
    s.set_facts(failed, { error: gad_error('transient', 'timeout') });
    assert.match(can_act(failed), /could not be read: timeout/);

    const denied = live(s, 'session', 'denied');
    s.set_facts(denied, { error: gad_error('denied', 'not yours') });
    assert.equal(can_act(denied), 'not yours');

    const locked = live(s, 'session', 'locked');
    s.set_facts(locked, { lock: { why: 'closing' } });
    assert.equal(can_act(locked), 'closing');

    const paid = live(s, 'paid', 'p', { paid: true });
    assert.equal(can_act(paid), 'already paid');

    const held = live(s, 'session', 'held');
    s.set_facts(held, { held: { why: 'changed under the pointer' } });
    assert.equal(can_act(held), 'changed under the pointer');

    const gone = live(s, 'session', 'gone');
    s.apply(gone, { gone: true });
    assert.match(can_act(gone), /gone/);

    const pane = s.local('pane', 'p', { tab: 1 });
    assert.match(can_act(pane), /no source/);

    assert.match(can_act(live(s, 'session', 'fine'), dead), /not live/, 'the first reason among several');
  });

  it('gives a reason of its own for a held, failed, unreachable or not live doc without a why', async () => {
    const { s } = setup();
    const doc = live(s, 'session', 'no-why');
    s.set_facts(doc, { held: { of: 'x' } });
    assert.equal(can_act(doc), 'it changed under the pointer');
    await assert.rejects(doc.action('set'), (e) => e.reason === 'it changed under the pointer');
    s.set_facts(doc, { error: gad_error('transient', '') });
    assert.equal(can_act(doc), 'it could not be read: transient');
    s.set_facts(doc, { not_live: {} });
    assert.equal(can_act(doc), 'its source cannot keep it live: not live');
    s.set_facts(doc, { unreachable: {} });
    assert.equal(can_act(doc), 'its source is unreachable: source unreachable');
  });

  it('ends at a cycle of ancestor relations', () => {
    const { s } = setup();
    class Loop extends Doc { static kind = 'loop'; static relations = { up: { kind: 'loop', ancestor: true } }; }
    s.register(Loop);
    const a = live(s, 'loop', 'a', { up: 'b' });
    const b = live(s, 'loop', 'b', { up: 'a' });
    assert.equal(read(() => can_act(a)), '');
    b.action('delete');
    assert.equal(read(() => can_act(a)), 'its up b is being deleted');
  });

  it('stops on a delete job, not on an update job or an action error', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'jobs');
    doc.action('inc');
    assert.equal(can_act(doc), '');
    s.set_facts(doc, { error: gad_error('transient', 'x', 'action') });
    assert.equal(can_act(doc), '');
    doc.action('delete');
    assert.match(can_act(doc), /being deleted/);
    await drain();
    assert.deepEqual(src.calls.map((c) => c.name), ['inc', 'delete'], 'neither is queued, so both are sent');
  });

  it('stops on a delete job on an ancestor through ancestor relations, recursively, and not other relations', () => {
    const { s } = setup();
    const repo = live(s, 'repo', 'r');
    const tree = live(s, 'tree', 't', { repo: 'r' });
    const viewer = live(s, 'session', 'v');
    const file = live(s, 'file', 'f', { tree: 't', viewer: 'v' });
    assert.equal(read(() => can_act(file)), '');
    viewer.action('delete');
    assert.equal(read(() => can_act(file)), '', 'a plain relation locks nothing');
    repo.action('delete');
    assert.match(read(() => can_act(file)), /repo r is being deleted/);
    assert.match(read(() => can_act(tree)), /repo r is being deleted/);
    assert.match(read(() => can_act(repo)), /being deleted/);
  });

  it('stops on a delete job on one of many ancestors while another has no data', () => {
    const { s } = setup();
    class Pile extends Doc { static kind = 'pile'; static relations = { repos: { kind: 'repo', many: true, ancestor: true } }; }
    s.register(Pile);
    const repo = live(s, 'repo', 'a');
    const pile = live(s, 'pile', 'p', { repos: ['a', 'unread'] });
    repo.action('delete');
    assert.equal(read(() => can_act(pile)), 'its repos a is being deleted');
  });

  it('stops every doc while the page travels', () => {
    const { s } = setup();
    const doc = live(s, 'session', 'travel');
    s.page_lock('moving to the new tree');
    assert.equal(can_act(doc), 'moving to the new tree');
    s.page_lock('');
    assert.equal(can_act(doc), 'the page is moving', 'only null unlocks');
    s.page_lock(null);
    assert.equal(can_act(doc), '');
  });

  it('stops a doc its source cannot keep live, with the source\'s why, until the source clears it', () => {
    const { s } = setup();
    const doc = live(s, 'session', 'unwatched');
    s.set_facts(doc, { not_live: { why: 'watch refused' } });
    assert.equal(can_act(doc), 'its source cannot keep it live: watch refused');
    s.set_facts(doc, { not_live: null });
    assert.equal(can_act(doc), '');
  });

  it('stops a doc whose owner the hub cannot reach, with the hub\'s why, until the hub reaches it again', () => {
    const { s } = setup();
    const doc = live(s, 'session', 'unwatched');
    s.set_facts(doc, { unreachable: { why: 'source unreachable' } });
    assert.equal(can_act(doc), 'its source is unreachable: source unreachable');
    s.set_facts(doc, { unreachable: null });
    assert.equal(can_act(doc), '');
  });

  it('does not stop on a reconnect alone, a source re-deriving, or the shown state', () => {
    const { s } = setup();
    const doc = live(s, 'session', 'reconnect');
    s.net.link = 'connecting';
    s.set_facts(doc, { deriving: true });
    assert.equal(read(() => doc.state), 'updating');
    assert.equal(can_act(doc), '');
  });

  it('is reactive: a reader of can_act is told when a reason ends', () => {
    const { s } = setup();
    const doc = live(s, 'session', 'react');
    s.set_facts(doc, { lock: { why: 'busy' } });
    const seen = [];
    const h = detached(() => { seen.push(can_act(doc)); });
    s.set_facts(doc, { lock: null });
    h.dispose();
    assert.deepEqual(seen, ['busy', '']);
  });

  it('makes doc.action refuse while it gives a reason', async () => {
    const { s, src } = setup();
    const doc = live(s, 'session', 'refuse');
    s.set_facts(doc, { live: false });
    await assert.rejects(doc.action('set', {}), (e) => e.reason === 'it is not live');
    await drain();
    assert.equal(src.calls.length, 0);
    assert.equal(jobs(doc).length, 0);
  });
});
