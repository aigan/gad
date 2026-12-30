// @tt-exercises gad/app-guide.md
// Follow the copied guide against one commit exported into an empty destination.
// A temporary commit combines the committed library with the candidate guide,
// excluding peers' unfinished library changes in this shared checkout.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { it } from 'node:test';
import { ROOT } from './support/node-run.mjs';

async function until(check, description) {
  const deadline = Date.now() + 5000;
  do {
    if (check()) return;
    await delay(5);
  } while (Date.now() < deadline);
  assert.fail(`timed out: ${description}`);
}

function upgradeStatus(url, origin) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...(origin ? { Origin: origin } : {}),
    } });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on('error', reject);
  });
}

it('the copied app guide reads Python updates and commits only allowed actions', { timeout: 20_000 }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gad-app-guide-'));
  let peer, exited, link, handle;
  let stderr = '';
  t.after(async () => {
    handle?.disconnect();
    link?.stop();
    try {
      if (peer && peer.exitCode === null && peer.signalCode === null) {
        peer.kill('SIGTERM');
        const force = setTimeout(() => peer.kill('SIGKILL'), 4000);
        force.unref();
        try { await exited; } finally { clearTimeout(force); }
      }
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    if (stderr) t.diagnostic(stderr);
  });

  const repo = path.join(tmp, 'repo');
  const app = path.join(tmp, 'consumer');
  fs.mkdirSync(repo);
  fs.mkdirSync(app);
  const committed = execFileSync('git', ['-c', `safe.directory=${ROOT}`, '-C', ROOT,
    'archive', 'HEAD', 'gad', 'protocol'], { maxBuffer: 32 * 1024 * 1024 });
  execFileSync('tar', ['-x', '-C', repo], { input: committed });
  fs.copyFileSync(path.join(ROOT, 'gad/app-guide.md'), path.join(repo, 'gad/app-guide.md'));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('add', 'gad', 'protocol');
  git('-c', 'user.name=guide-test', '-c', 'user.email=guide@example.invalid', 'commit', '-qm', 'candidate copy');
  const pin = git('rev-parse', 'HEAD');
  const archive = execFileSync('git', ['-C', repo, 'archive', pin, 'gad', 'protocol'], { maxBuffer: 32 * 1024 * 1024 });
  execFileSync('tar', ['-x', '-C', app], { input: archive });
  fs.writeFileSync(path.join(app, 'gad-commit.txt'), `${pin}\n`);
  // The guide unpacks the engine with npm pack; the package npm install put behind the reactive/
  // link is that same package at the version package.json names, and needs no network here.
  const engine = path.join(ROOT, 'reactive');
  const { dependencies } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(engine, 'package.json'), 'utf8')).version, dependencies['@liquefy/reactive']);
  fs.cpSync(engine, path.join(app, 'reactive'), { recursive: true, dereference: true });
  assert.deepEqual(fs.readdirSync(app).sort(), ['gad', 'gad-commit.txt', 'protocol', 'reactive']);

  const guide = fs.readFileSync(path.join(app, 'gad/app-guide.md'), 'utf8');
  for (const name of ['hub.mjs', 'source.py', 'index.html', 'page.mjs']) {
    const heading = `## ${name}\n`;
    const section = guide.split(heading);
    assert.equal(section.length, 2, `one ${name} section`);
    const block = section[1].match(/```\w+\n([\s\S]*?)\n```/);
    assert.ok(block, `complete ${name} code block`);
    fs.writeFileSync(path.join(app, name), `${block[1]}\n`);
  }
  peer = spawn(process.execPath, ['hub.mjs'], { cwd: app, stdio: ['ignore', 'pipe', 'pipe'] });
  exited = once(peer, 'exit');
  peer.stderr.on('data', (bytes) => { stderr += bytes; });
  const lines = readline.createInterface({ input: peer.stdout });
  const [line] = await once(lines, 'line', { signal: globalThis.AbortSignal.timeout(5000) });
  const { url, source_pid: sourcePid } = JSON.parse(line);
  const address = new URL(url);
  const ws = new URL('/gad', address);
  ws.searchParams.set('token', address.hash.slice(1));
  assert.equal(await upgradeStatus(new URL('/gad', address)), 403, 'no capability is refused');
  assert.equal(await upgradeStatus(ws, 'https://other.example'), 403, 'foreign browser Origin is refused');
  for (const file of ['', 'page.mjs', 'gad/doc.mjs', 'reactive/src/cascade.js', 'reactive/src/lib/utility.js']) {
    const response = await fetch(new URL(`/${file}`, address));
    assert.equal(response.status, 200, `${file || 'index'} is served`);
    await response.arrayBuffer();
  }
  assert.equal((await fetch(new URL('/source.py', address))).status, 404, 'source script stays off HTTP');

  const module = (name) => import(pathToFileURL(path.join(app, 'gad', name)).href);
  const { Doc } = await module('doc.mjs');
  const { Store } = await module('store.mjs');
  const { Link, websocket_transport } = await module('link.mjs');
  const { track, need, settled } = await module('track.mjs');
  class Counter extends Doc { static kind = 'counter'; }
  const store = new Store().register(Counter);
  ws.protocol = 'ws:';
  link = new Link({ store, transport: websocket_transport(ws.href) }).start();
  const counter = store.doc('counter', 'main');
  const host = { setAttribute() {}, removeAttribute() {}, text: '' };
  handle = track(host, () => {
    const [data] = need(store.doc('counter', 'main').data);
    host.text = `${data.count} — ${data.notice}`;
  });
  await until(() => host.text === '0 — initial' && counter.live, 'initial tracked draw');
  assert.equal(link.actor, 'demo:writer', 'the admitted hub actor reaches the page');
  process.kill(sourcePid, 'SIGUSR1');
  await until(() => host.text === '0 — source update', 'a source update reaches the host');
  assert.equal(await counter.action('increment'), 1);
  await settled();
  assert.equal(host.text, '1 — source update', 'the action settles after its commit reaches the page');
  const version = counter.version;
  await counter.action('increment', { dry_run: true });
  assert.deepEqual(counter.version, version, 'a dry run commits nothing');
  await assert.rejects(counter.action('set', { count: 999 }), (error) => error.class === 'denied');
  assert.equal(counter.data.count, 1, 'denied set changed nothing');
  handle.disconnect();
  await settled();
  assert.deepEqual([counter.subscribed, store.idle.has(counter)], [true, true], 'an unused doc stays subscribed for a while');
  store.evict_idle();
  assert.equal(counter.subscribed, false, 'and is then released');
  handle.connect();
  await until(() => counter.live, 'reconnected host resumes its doc');
  assert.equal(host.text, '1 — source update');
  handle.disconnect();
  link.stop();
  peer.kill('SIGTERM');
  const [code, signal] = await exited;
  assert.deepEqual([code, signal], [0, null], stderr);
  assert.throws(() => process.kill(sourcePid, 0), { code: 'ESRCH' }, 'the Python child was reaped');
});
