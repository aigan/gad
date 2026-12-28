// The two ends of the source hop against each other: Gad's hub with a
// RemoteSource (gad/hub-source.mjs) and the Python source library
// (protocol/source.py) in a python3 process, joined by its stdin and stdout.
// test/source-hop.test.mjs and test/test_source.py each drive one end through
// the fixtures of protocol/source-fixtures/; nothing else shows that the two
// ends understand each other.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';

import { Hub } from '../gad/hub.mjs';
import { RemoteSource, decode } from '../gad/hub-source.mjs';
import { until, within } from './support/link.mjs';
import { ROOT } from './support/node-run.mjs';

// The library needs Python 3.11 (protocol/README.md, A source in Python). Fail
// rather than skip: Node's summary does not count a skipped suite.
const probe = spawnSync('python3', ['-I', '-c', 'import sys; print(sys.version_info >= (3, 11))'], { encoding: 'utf8', timeout: 2000 });
if (probe.error && probe.error.code !== 'ENOENT') throw probe.error;
assert.ok(probe.status === 0 && probe.stdout.trim() === 'True', 'npm test needs python3 3.11 or later on the path');

const job = { kind: 'job', key: 'j1' };
const tx_with = (pick) => (m) => m.type === 'tx' && m.changes.some(pick);

async function fixture(t) {
  const remote = new RemoteSource({ serves: () => true, actor: 'hub:live', build: 'hub-1' });
  const hub = new Hub({ ver_base: 'hub-live', build: 'hub-1', sources: [remote] });
  const up = []; // what the hub sent the source
  const hooks = []; // what the library told its host
  let ended = null; // how the hub ended the connection itself, if it did
  let peer_failure;
  let stderr = '';

  const peer = spawn('python3', ['-I', '-B', path.join(ROOT, 'test/support/source_peer.py'), ROOT], { stdio: ['pipe', 'pipe', 'pipe'] });
  const failed = (error) => { peer_failure ??= error; };
  peer.once('error', failed);
  peer.stdin.on('error', failed);
  const peer_closed = new Promise((resolve) => {
    peer.once('close', (code, signal) => {
      failed(new Error(`Python source peer exited (${signal ?? code})`));
      resolve({ code, signal });
    });
  });
  t.after(async () => {
    peer.stdin.end();
    try {
      const { code, signal } = await within(peer_closed, 'the Python source peer to exit after stdin closed');
      assert.equal(code, 0, `Python source peer exited (${signal ?? code})`);
    } catch (error) {
      if (peer.kill('SIGKILL')) await within(peer_closed, 'the Python source peer to exit after SIGKILL');
      throw error;
    } finally { remote.close(); }
  });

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
      try { hooks.push(JSON.parse(line)); } catch { failed(new Error(`the peer wrote: ${line}`)); }
    }
  });

  function wait_for(pred, what) {
    return until(() => {
      if (peer_failure) throw new Error(`waiting for ${what}: ${peer_failure.message}`, { cause: peer_failure });
      return pred();
    }, what);
  }
  const sent = (type) => up.filter((m) => m.type === type);
  await wait_for(() => sent('hello').length, "the hub to answer the source's welcome");

  async function subscribe(actor) {
    const conn = hub.connect({ actor });
    const got = [];
    const send = (msg) => { conn.receive(msg); hub.flush(); };
    const find = (pick, what) => wait_for(() => {
      hub.flush();
      got.push(...conn.take());
      return got.find(pick);
    }, what);
    send({ type: 'sub', id: 1, ...job });
    const ready = await find((m) => m.type === 'ready' && m.id === 1, `the subscription for ${actor}`);
    return { send, find, ready };
  }
  return { remote, sent, subscribe, wait_for, hooks, get ended() { return ended; } };
}

describe('the Python source library and the relaying hub, joined', () => {
  it('the hub answers the welcome of the library with a hello of the same proto', async (t) => {
    const { sent, remote } = await fixture(t);
    assert.deepEqual(sent('hello'), [{ type: 'hello', proto: 2, build: 'hub-1', actor: 'hub:live' }]);
    assert.equal(remote.owner, 'source:live');
  });

  it('a tab reads a doc the source makes when it is first wanted, and the change the source makes later', async (t) => {
    const { subscribe, hooks } = await fixture(t);
    const one = await subscribe('user:a');
    const first = await one.find(tx_with((ch) => ch.key === 'j1' && ch.data), 'the doc');
    assert.equal(first.owner, 'source:live');
    assert.deepEqual(first.changes[0].data, { state: 'queued', n: 1 });
    assert.deepEqual(one.ready.version, { ver_base: first.ver_base, ver_g: first.ver_g });
    const pushed = await one.find(tx_with((ch) => ch.patch?.state === 'running'), 'the source\'s later change');
    assert.equal(pushed.ver_g, first.ver_g + 1);
    assert.deepEqual(hooks, [{ hook: 'wanted', kind: 'job', key: 'j1' }]);
  });

  it('a second tab is answered from what the hub holds, on the one upstream subscription', async (t) => {
    const { subscribe, sent } = await fixture(t);
    const one = await subscribe('user:a');
    await one.find(tx_with((ch) => ch.patch?.state === 'running'), 'the updated doc at the hub');
    const two = await subscribe('user:b');
    const whole = await two.find(tx_with((ch) => ch.key === 'j1' && ch.data), 'the doc from the hub');
    assert.deepEqual(whole.changes[0].data, { state: 'running', n: 1 });
    assert.deepEqual(sent('sub').map(({ kind, key }) => ({ kind, key })), [{ kind: 'job', key: 'j1' }]);
  });

  it('a tab\'s action runs in the source as that tab\'s actor, and both tabs get its change', async (t) => {
    const { subscribe, wait_for, hooks } = await fixture(t);
    const one = await subscribe('user:a');
    const two = await subscribe('user:b');
    one.send({ type: 'method', id: 2, req: 'req-1', name: 'set', kind: 'job', key: 'j1', params: { n: 2 }, version: null });
    const result = await one.find((m) => m.type === 'result' && m.id === 2, 'the answer of the action');
    assert.equal(result.error, undefined);
    assert.deepEqual(result.result, { took: ['n'] });
    assert.equal(result.versions.length, 1);
    const [at] = result.versions;
    for (const tab of [one, two]) {
      const tx = await tab.find(tx_with((ch) => ch.patch?.n === 2), 'the change of the action');
      assert.deepEqual({ ver_base: tx.ver_base, ver_g: tx.ver_g }, { ver_base: at.ver_base, ver_g: at.ver_g });
    }
    const method = await wait_for(() => hooks.find((h) => h.hook === 'method'), 'the method hook');
    assert.deepEqual(method, { hook: 'method', name: 'set', actor: 'user:a', req: 'req-1' });
  });

  it('an action the source refuses is answered with its error class', async (t) => {
    const { subscribe } = await fixture(t);
    const two = await subscribe('user:b');
    two.send({ type: 'method', id: 2, req: 'req-2', name: 'drop', kind: 'job', key: 'j1', params: {}, version: null });
    const result = await two.find((m) => m.type === 'result' && m.id === 2, 'the answer of the refused action');
    assert.equal(result.error.class, 'denied');
  });

  it('the source hears that the doc is unwanted when the last tab stops reading it, and not before', async (t) => {
    const f = await fixture(t);
    const one = await f.subscribe('user:a');
    const two = await f.subscribe('user:b');
    one.send({ type: 'unsub', id: 2, ...job });
    await one.find((m) => m.type === 'ready' && m.id === 2, 'the first unsubscription');
    assert.equal(f.sent('unsub').length, 0);
    two.send({ type: 'unsub', id: 2, ...job });
    await f.wait_for(() => f.hooks.find((h) => h.hook === 'unwanted'), 'the library to say the doc is unwanted');
    assert.deepEqual(f.sent('unsub').map(({ kind, key }) => ({ kind, key })), [{ kind: 'job', key: 'j1' }]);
    assert.equal(f.ended, null);
  });
});
