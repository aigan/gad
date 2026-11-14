// The two ends of the source hop against each other: Gad's hub with a
// RemoteSource (gad/hub-source.mjs) and the Python source library
// (protocol/source.py) in a python3 process, joined by its stdin and stdout.
// test/source-hop.test.mjs and test/test_source.py each drive one end through
// the fixtures of protocol/source-fixtures/; nothing else shows that the two
// ends understand each other.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { Hub } from '../gad/hub.mjs';
import { RemoteSource, decode } from '../gad/hub-source.mjs';
import { ROOT } from './support/node-run.mjs';

// The library needs Python 3.11 (protocol/README.md, A source in Python).
const probe = spawnSync('python3', ['-I', '-c', 'import sys; print(sys.version_info >= (3, 11))'], { encoding: 'utf8' });
const skip = probe.status === 0 && probe.stdout.trim() === 'True' ? false : 'needs python3 3.11 or later on the path';

/** Resolves once `test()` is truthy, with its value; rejects with `what` after two seconds. */
async function until(test, what) {
  for (let i = 0; i < 400; i += 1) {
    const got = test();
    if (got) return got;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('the Python source library and the relaying hub, joined', { skip }, () => {
  let peer;
  let hub;
  let remote;
  let ended = null; // how the hub ended the connection itself, if it did
  const up = []; // what the hub sent the source
  const hooks = []; // what the library told its host
  let stderr = '';

  /** A tab: `send` a message, `got` everything the hub sent it but its welcome. */
  const tab = (actor) => {
    const conn = hub.connect({ actor });
    const got = [];
    const read = () => { hub.flush(); got.push(...conn.take().filter((m) => m.type !== 'welcome')); return got; };
    return { send: (msg) => { conn.receive(msg); hub.flush(); }, read, find: (pick, what) => until(() => read().find(pick), what) };
  };
  const tx_with = (pick) => (m) => m.type === 'tx' && m.changes.some(pick);
  const sent = (type) => up.filter((m) => m.type === type);

  before(async () => {
    peer = spawn('python3', ['-I', '-B', path.join(ROOT, 'test/support/source_peer.py'), ROOT], { stdio: ['pipe', 'pipe', 'pipe'] });
    remote = new RemoteSource({ serves: () => true, actor: 'hub:live', build: 'hub-1' });
    hub = new Hub({ ver_base: 'hub-live', build: 'hub-1', sources: [remote] });
    const link = remote.connect({
      send: (line) => { up.push(decode(line)); peer.stdin.write(line); },
      close: (how) => { ended = how; },
    });
    peer.stdout.on('data', (chunk) => link.receive_bytes(chunk));
    peer.stdout.on('end', () => link.closed());
    peer.stderr.setEncoding('utf8');
    peer.stderr.on('data', (text) => {
      stderr += text;
      const whole = stderr.split('\n');
      stderr = whole.pop();
      for (const line of whole) {
        try { hooks.push(JSON.parse(line)); } catch { throw new Error(`the peer wrote: ${line}`); }
      }
    });
    await until(() => sent('hello').length, 'the hub to answer the source\'s welcome');
  });

  after(async () => {
    peer.stdin.end();
    await new Promise((r) => { peer.once('close', r); });
    remote.close();
  });

  it('the hub answers the welcome of the library with a hello of the same proto', () => {
    assert.deepEqual(sent('hello'), [{ type: 'hello', proto: 2, build: 'hub-1', actor: 'hub:live' }]);
    assert.equal(remote.owner, 'router:live');
  });

  let one;
  let two;

  it('a tab reads a doc the source makes when it is first wanted, and the change the source makes later', async () => {
    one = tab('user:a');
    one.send({ type: 'sub', id: 1, kind: 'job', key: 'j1' });
    const first = await one.find(tx_with((ch) => ch.key === 'j1' && ch.data), 'the doc');
    assert.equal(first.owner, 'router:live');
    assert.deepEqual(first.changes[0].data, { state: 'queued', n: 1 });
    const ready = await one.find((m) => m.type === 'ready' && m.id === 1, 'the ready of the sub');
    assert.deepEqual(ready.version, { ver_base: first.ver_base, ver_g: first.ver_g });
    const pushed = await one.find(tx_with((ch) => ch.patch?.state === 'running'), 'the source\'s later change');
    assert.equal(pushed.ver_g, first.ver_g + 1);
    assert.deepEqual(hooks, [{ hook: 'wanted', kind: 'job', key: 'j1' }]);
  });

  it('a second tab is answered from what the hub holds, on the one upstream subscription', async () => {
    two = tab('user:b');
    two.send({ type: 'sub', id: 1, kind: 'job', key: 'j1' });
    const whole = await two.find(tx_with((ch) => ch.key === 'j1' && ch.data), 'the doc from the hub');
    assert.deepEqual(whole.changes[0].data, { state: 'running', n: 1 });
    await two.find((m) => m.type === 'ready' && m.id === 1, 'the ready of the second sub');
    assert.deepEqual(sent('sub').map(({ kind, key }) => ({ kind, key })), [{ kind: 'job', key: 'j1' }]);
  });

  it('a tab\'s action runs in the source as that tab\'s actor, and both tabs get its change', async () => {
    one.send({ type: 'method', id: 2, req: 'req-1', name: 'set', kind: 'job', key: 'j1', params: { n: 2 }, version: null });
    const result = await one.find((m) => m.type === 'result' && m.id === 2, 'the answer of the action');
    assert.equal(result.error, undefined);
    assert.deepEqual(result.result, { took: ['n'] });
    assert.equal(result.versions.length, 1);
    const [at] = result.versions;
    for (const t of [one, two]) {
      const tx = await t.find(tx_with((ch) => ch.patch?.n === 2), 'the change of the action');
      assert.deepEqual({ ver_base: tx.ver_base, ver_g: tx.ver_g }, { ver_base: at.ver_base, ver_g: at.ver_g });
    }
    assert.deepEqual(hooks.at(-1), { hook: 'method', name: 'set', actor: 'user:a', req: 'req-1' });
  });

  it('an action the source refuses is answered with its error class', async () => {
    two.send({ type: 'method', id: 2, req: 'req-2', name: 'drop', kind: 'job', key: 'j1', params: {}, version: null });
    const result = await two.find((m) => m.type === 'result' && m.id === 2, 'the answer of the refused action');
    assert.equal(result.error.class, 'denied');
  });

  it('the source hears that the doc is unwanted when the last tab stops reading it, and not before', async () => {
    one.send({ type: 'unsub', kind: 'job', key: 'j1' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(sent('unsub').length, 0);
    two.send({ type: 'unsub', kind: 'job', key: 'j1' });
    await until(() => hooks.find((h) => h.hook === 'unwanted'), 'the library to say the doc is unwanted');
    assert.deepEqual(sent('unsub').map(({ kind, key }) => ({ kind, key })), [{ kind: 'job', key: 'j1' }]);
    assert.equal(ended, null);
  });
});
