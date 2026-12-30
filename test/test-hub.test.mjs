// The test hub program (gad/test-hub.mjs): what it reports and answers for unusual input.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '../gad/test-hub.mjs';

// @tt-exercises gad/memory-source.mjs

const PROGRAM = fileURLToPath(new URL('../gad/test-hub.mjs', import.meta.url));

// The longest Unix socket path `serve` takes, in bytes.
const PATH_MAX = process.platform === 'linux' ? 107 : 103;
/** A new directory in which every socket path of these tests fits: under `os.tmpdir()`, else under `/tmp`. */
const temp_dir = (t) => {
  // The longest of these paths, with the six characters mkdtemp adds.
  const longest = path.join(os.tmpdir(), 'gad-th-XXXXXX', '__proto__.sock');
  const parent = Buffer.byteLength(longest) <= PATH_MAX ? os.tmpdir() : '/tmp';
  const dir = fs.mkdtempSync(path.join(parent, 'gad-th-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('an error with an empty message is answered with its name', async (t) => {
  const { command, close } = await serve({ dir: temp_dir(t) }, () => {});
  t.after(close);
  const answer = command({ id: 1, get commit() { throw new Error(''); } });
  assert.equal(answer.error, 'Error');
});

test('ready lists a source named __proto__', async (t) => {
  const dir = temp_dir(t);
  const events = [];
  const { close } = await serve({ dir, sources: [{ name: '__proto__', actor: null, kinds: [] }] }, (e) => events.push(e));
  t.after(close);
  assert.deepEqual(Object.entries(JSON.parse(JSON.stringify(events[0])).ready), [['__proto__', `${dir}/__proto__.sock`]]);
});

for (const kind of ['job', '__proto__']) {
  test(`every actor may set a doc whose kind, ${kind}, came with a commit`, async (t) => {
    /** @type {(msg: {type: string, error?: object}) => void} */
    let answered;
    const result = new Promise((resolve) => { answered = resolve; });
    const { command, close, hub } = await serve({ dir: temp_dir(t), docs: [{ kind: 'board', key: 'b1', data: {} }] },
      (e) => { if (e.got?.type === 'result') answered(e.got); });
    t.after(close);
    command({ id: 1, commit: [{ kind, key: 'k1', data: { title: 'one' } }] });
    command({ id: 2, tab: 'a', send: { type: 'method', id: 1, name: 'set', kind, key: 'k1', params: { title: 'two' }, version: null } });
    assert.equal((await result).error, undefined);
    assert.deepEqual(hub.sources[0].view(kind, 'k1').data, { title: 'two' });
  });
}

/** Connects a source `r` to a served hub. `settled` resolves when its link is up or the hub closed the connection. */
const connected = async (t, dead_ms) => {
  const events = [];
  const dir = temp_dir(t);
  let answered;
  const up = new Promise((resolve) => { answered = resolve; });
  const { command, close, hub } = await serve({ dir, sources: [{ name: 'r', kinds: ['job'] }] },
    (e) => { events.push(e); if (e.state === 'up') answered(); });
  t.after(close);
  if (dead_ms !== undefined) hub.sources[1].dead_ms = dead_ms;
  const sock = net.connect(`${dir}/r.sock`);
  sock.on('error', () => {});
  t.after(() => sock.destroy());
  await once(sock, 'connect');
  // Not once(), which rejects on the error of writing to a closed socket.
  const closed = new Promise((resolve) => { sock.on('close', resolve); });
  return { command, events, sock, settled: Promise.race([up, closed]) };
};
const WELCOME = `${JSON.stringify({ type: 'welcome', ver_base: 'r-a', owner: 'source:r', proto: 1 })}\n`;

test('a source whose line takes longer than the dead time to arrive stays connected', async (t) => {
  const { events, sock, settled } = await connected(t, 400);
  for (const char of WELCOME.slice(0, 16)) {
    sock.write(char);
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  sock.write(WELCOME.slice(16));
  await settled;
  assert.deepEqual(events.slice(1).map((e) => e.got?.type ?? e.sent?.type ?? e.state), ['welcome', 'hello', 'up']);
});

test('each line of one chunk is reported before what the hub does with it', async (t) => {
  const { events, sock, settled } = await connected(t);
  sock.write(`${WELCOME}{"type":"offline"}\n`);
  await settled;
  assert.deepEqual(events.slice(1).map((e) => e.got?.type ?? e.sent?.type ?? e.state), ['welcome', 'hello', 'up', 'offline', 'offline']);
});

test('a start through a symlinked path serves', async (t) => {
  const dir = temp_dir(t);
  fs.symlinkSync(path.dirname(PROGRAM), path.join(dir, 'gad'));
  const child = spawn(process.execPath, [path.join(dir, 'gad', 'test-hub.mjs'), JSON.stringify({ dir })], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  let text = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { text += chunk; });
  const closed = once(child, 'close');
  child.stdin.end();
  await closed;
  assert.equal(text, '{"ready":{}}\n');
});

test('a command line that is null or not JSON is reported, and later ones still run, the last without a line feed', async (t) => {
  const child = spawn(process.execPath, [PROGRAM, JSON.stringify({ dir: temp_dir(t) })], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  let text = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { text += chunk; });
  const closed = once(child, 'close');
  child.stdin.end(`null\noops\n${JSON.stringify({ id: 1, commit: [] })}`);
  await closed;
  assert.equal(text, '{"ready":{}}\n{"error":"a command is commit, tab or drop"}\n{"error":"not JSON: oops"}\n{"id":1,"ver_g":0}\n');
});

test('a tab the hub closed is reported, and a later send to it is answered with an error', async (t) => {
  const events = [];
  const { command, close } = await serve({ dir: temp_dir(t) }, (e) => events.push(e));
  t.after(close);
  command({ id: 1, tab: 'a', send: { type: 'nope' } });
  assert.deepEqual(events.at(-1), { tab: 'a', closed: { code: 1008, why: 'the hub receives no nope' } });
  assert.deepEqual(command({ id: 2, tab: 'a', send: { type: 'nope' } }), { id: 2, error: 'the hub closed tab a' });
});

test('a source whose socket cannot listen leaves no other socket listening', async (t) => {
  const dir = temp_dir(t);
  fs.writeFileSync(path.join(dir, 'b.sock'), '');
  await assert.rejects(serve({ dir, sources: [{ name: 'a' }, { name: 'b' }] }, () => {}), { code: 'EADDRINUSE' });
  assert.equal(fs.existsSync(path.join(dir, 'a.sock')), false);
});

test('a socket path over the limit is rejected, and leaves no other socket listening', async (t) => {
  const dir = temp_dir(t);
  /** A source name whose socket path is `bytes` long. */
  const name_of = (bytes) => 'n'.repeat(bytes - Buffer.byteLength(`${dir}/.sock`));
  const longest = await serve({ dir, sources: [{ name: name_of(PATH_MAX) }] }, () => {});
  await longest.close();
  const events = [];
  await assert.rejects(serve({ dir, sources: [{ name: 'a' }, { name: name_of(PATH_MAX + 1) }] }, (e) => events.push(e)),
    { code: 'ENAMETOOLONG' });
  assert.deepEqual(events.filter((e) => e.ready), []);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a command line that is not UTF-8 is reported and ends the program', async (t) => {
  const child = spawn(process.execPath, [PROGRAM, JSON.stringify({ dir: temp_dir(t) })], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  let text = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { text += chunk; });
  const closed = once(child, 'close');
  child.stdin.write(Uint8Array.of(0xff, 10));
  const [code] = await closed;
  assert.equal(code, 0);
  assert.equal(text, '{"ready":{}}\n{"error":"shape: a line that is not UTF-8"}\n');
});

test('a tab connects as the actor its first command names, else as tab:<name>', async (t) => {
  const events = [];
  const { command, close } = await serve({ dir: temp_dir(t) }, (e) => events.push(e));
  t.after(close);
  command({ id: 1, tab: 'a', actor: 'user:x', send: { type: 'nope' } });
  command({ id: 2, tab: 'b', send: { type: 'nope' } });
  assert.deepEqual(events.filter((e) => e.got?.type === 'welcome').map((e) => [e.tab, e.got.actor]), [['a', 'user:x'], ['b', 'tab:b']]);
});

test('dropping a source ends its connections and answers how many there were', async (t) => {
  const { command, sock, settled } = await connected(t);
  sock.resume();
  sock.write(WELCOME);
  await settled;
  const ended = once(sock, 'close');
  assert.deepEqual(command({ id: 1, drop: 'r' }), { id: 1, dropped: 1 });
  await ended;
});

test('a command that names no source to drop, or nothing to do, is answered with an error', async (t) => {
  const { command, close } = await serve({ dir: temp_dir(t) }, () => {});
  t.after(close);
  assert.deepEqual(command({ id: 1, drop: 'nope' }), { id: 1, error: 'no source nope' });
  assert.deepEqual(command({ id: 2 }), { id: 2, error: 'a command is commit, tab or drop' });
});

test('a source line that is not UTF-8 ends that connection, and the hub keeps running', async (t) => {
  const { command, sock, settled } = await connected(t);
  sock.resume();
  sock.write(Uint8Array.of(0xff, 10));
  await settled; // resolves on the close, as a source that sends no welcome is never up
  assert.equal(sock.destroyed, true);
  assert.deepEqual(command({ id: 1, commit: [] }), { id: 1, ver_g: 0 });
});

for (const signal of /** @type {const} */ (['SIGTERM', 'SIGINT'])) {
  test(`${signal} removes the socket files and ends the program`, async (t) => {
    const dir = temp_dir(t);
    const config = JSON.stringify({ dir, sources: [{ name: 'r' }] });
    const child = spawn(process.execPath, [PROGRAM, config], { stdio: ['pipe', 'pipe', 'inherit'] });
    t.after(() => child.kill('SIGKILL'));
    const closed = once(child, 'close');
    // The answer shows that the program reads stdin, so its signal handlers are set.
    child.stdin.write(`${JSON.stringify({ id: 1, commit: [] })}\n`);
    let text = '';
    child.stdout.setEncoding('utf8');
    while (!text.includes('"id":1')) text += (await once(child.stdout, 'data'))[0];
    child.kill(signal);
    assert.deepEqual(await closed, [0, null]);
    assert.equal(fs.existsSync(path.join(dir, 'r.sock')), false);
  });
}

test('the whole reply is written before the program exits', async (t) => {
  const child = spawn(process.execPath, [PROGRAM, JSON.stringify({ dir: temp_dir(t) })], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  const id = 'x'.repeat(4 * 1024 * 1024);
  let text = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { text += chunk; });
  // Once it runs, hold off reading, so the reply does not fit in the pipe when the program reaches its end.
  await once(child.stdout, 'data');
  child.stdout.pause();
  const closed = once(child, 'close');
  child.stdin.end(`${JSON.stringify({ id, commit: [] })}\n`);
  await new Promise((resolve) => { setTimeout(resolve, 200); });
  child.stdout.resume();
  await closed;
  const reply = JSON.parse(text.trimEnd().split('\n').at(-1));
  assert.equal(reply.id, id);
});
