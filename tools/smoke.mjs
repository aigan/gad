// The browser smoke: serves the repository with a strict CSP
// (serve.mjs) and loads smoke/ in headless Chrome, which runs gad/engine.mjs
// in the page and in a module worker. Exits non-zero unless both pass.
// `track` loads smoke/track.html instead: track's browser scenarios. `ws`
// loads smoke/ws.html against two hubs served on this server (ws_hubs below),
// with every frame the server sends split and joined at byte boundaries.
// `cache` loads smoke/cache.html against one hub whose source the page
// changes through /smoke-ctl/commit (cache_hub below): IndexedDB in a real
// browser, across a real reload. `demos` loads examples/todo/check.html: the
// TODO demo's kept ideas against the in-memory hub inside the page. `devtools`
// loads smoke/devtools.html with Chrome's custom formatters turned on over the
// DevTools protocol (formatted below), since Chrome calls no formatter otherwise.
//
//   node tools/smoke.mjs [page]   $CHROME names the browser (default: google-chrome)
//   node tools/smoke.mjs list-large   measure all four list scenarios with 1,000 rows
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from './serve.mjs';
import { attach } from '../gad/hub-ws.mjs';
import { Hub, Source } from '../gad/hub.mjs';

/**
 * The writes of one socket, queued so their order holds: frames that arrive
 * within 3 ms are joined, and the joined bytes go out one byte per write for
 * the first 12 (every header boundary) and then in 997-byte pieces, 1 ms apart.
 */
function split_and_join() {
  const state = new WeakMap();
  const of = (socket) => {
    let st = state.get(socket);
    if (!st) state.set(socket, st = { pending: [], bytes: 0, idle: null, chain: Promise.resolve(), timer: null });
    return st;
  };
  const forwarded = (st, n) => {
    st.bytes -= n;
    if (st.bytes === 0) { st.idle.resolve(); st.idle = null; }
  };
  const flush = (socket, st) => {
    clearTimeout(st.timer);
    st.timer = null;
    const all = Buffer.concat(st.pending.splice(0));
    if (all.length) {
      st.chain = st.chain.then(async () => {
        const cuts = [...Array(Math.min(12, all.length)).keys()].map((i) => i + 1);
        for (let at = 12 + 997; at < all.length; at += 997) cuts.push(at);
        let from = 0;
        for (const to of [...cuts, all.length]) {
          if (to <= from) continue;
          if (socket.destroyed) { forwarded(st, all.length - from); return; }
          socket.write(all.subarray(from, to));
          forwarded(st, to - from);
          from = to;
          await new Promise((r) => setTimeout(r, 1));
        }
      });
    }
  };
  const write = (socket, bytes) => {
    const st = of(socket);
    st.idle ??= Promise.withResolvers();
    st.bytes += bytes.length;
    st.pending.push(bytes);
    st.timer ??= setTimeout(() => flush(socket, st), 3);
    return true;
  };
  // The end waits for every write before it.
  const end = (socket) => {
    const st = of(socket);
    flush(socket, st);
    st.chain = st.chain.then(() => socket.end());
  };
  return {
    write, end,
    buffered: (socket) => state.get(socket)?.bytes ?? 0,
    drained: (socket) => state.get(socket)?.idle?.promise ?? Promise.resolve(),
  };
}

/** Two hubs over one source on `server`: `/gad`, the old version, and `/gad-next`. */
function ws_hubs(server) {
  const held = Promise.withResolvers();
  const holding = Promise.withResolvers();
  const actions = { board: { async hold(params, tx) { holding.resolve(); await held.promise; tx.set(this, { held: true }); return 'done'; } } };
  const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['board'], actions, authorize: { board: () => true }, docs: [{ kind: 'board', key: 'b', data: { n: 0 } }] });
  const opts = split_and_join();
  const old = attach(server, new Hub({ ver_base: 'H1', sources: [source], auto: true }), { ...opts, path: '/gad' });
  attach(server, new Hub({ ver_base: 'H2', sources: [source], auto: true }), { ...opts, path: '/gad-next' });
  let stopped = null;
  const ctl = {
    '/smoke-ctl/held': () => holding.promise,
    '/smoke-ctl/stop': () => { stopped = old.stop({ timeout: 5000 }); },
    '/smoke-ctl/release': () => held.resolve(),
    '/smoke-ctl/report': () => stopped,
  };
  return async (req, res) => {
    const fn = ctl[req.url];
    if (!fn) return false;
    const out = await fn();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out ?? null));
    return true;
  };
}

/**
 * One hub on `/gad` over a source of boards, cards, a list and a tree; the
 * connection's actor is its `?user=`. POST `/smoke-ctl/commit` with
 * `{changes}` commits them, with `{restart}` restarts the source under that
 * `ver_base`.
 */
function cache_hub(server) {
  const pad = 'x'.repeat(1000);
  const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['board', 'card', 'list', 'tree'], docs: [
    { kind: 'board', key: 'b', data: { n: 0 } },
    { kind: 'card', key: 'c1', data: { t: 'one' } },
    { kind: 'card', key: 'c2', data: { t: 'two' } },
    { kind: 'list', key: 'l', data: { title: 'list' }, members: [{ kind: 'card', key: 'c1' }, { kind: 'card', key: 'c2' }] },
    ...['e1', 'e2', 'chosen'].map((key) => ({ kind: 'board', key, data: { pad } })),
    { kind: 'tree', key: 't', data: { pad } },
  ] });
  attach(server, new Hub({ ver_base: 'H1', sources: [source], auto: true }),
    { path: '/gad', actor_of: (req) => new URL(req.url, 'http://x').searchParams.get('user') ?? 'user:ann' });
  return async (req, res) => {
    if (req.url !== '/smoke-ctl/commit') return false;
    let body = '';
    for await (const c of req) body += c;
    const { changes, restart } = JSON.parse(body);
    const out = restart ? source.restart(restart) : source.commit(changes);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
    return true;
  };
}

/**
 * Load `url` in the Chrome whose profile is `profile`, started with
 * `--remote-debugging-port=0`, with custom formatters on, and resolve with the
 * outcome as the page's DOM would give it: pass when the page's own checks
 * pass, Chrome formatted the logged doc with the formatter's header and body,
 * and no formatter failed.
 */
async function formatted(url, profile, signal) {
  const port_file = path.join(profile, 'DevToolsActivePort');
  while (!fs.existsSync(port_file)) {
    await delay(50, undefined, { signal });
  }
  const port = fs.readFileSync(port_file, 'utf8').split('\n')[0];
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal })).json();
  const ws = new WebSocket(pages.find((p) => p.type === 'page').webSocketDebuggerUrl);
  signal.addEventListener('abort', () => ws.close(), { once: true });
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('no DevTools connection')); });
  let ids = 0;
  const waiting = new Map();
  const logged = [];
  const done = Promise.withResolvers();
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id) return waiting.get(msg.id)?.(msg);
    if (msg.method !== 'Runtime.consoleAPICalled') return;
    logged.push(msg.params);
    if (msg.params.args[0]?.value === 'smoke-result') done.resolve(msg.params.args[1].value);
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    waiting.set(++ids, resolve);
    ws.send(JSON.stringify({ id: ids, method, params }));
  });
  await send('Runtime.enable');
  await send('Runtime.setCustomObjectFormatterEnabled', { enabled: true });
  await send('Page.navigate', { url });
  const page = JSON.parse(await done.promise);
  const preview = logged.flatMap((l) => l.args).find((a) => a.customPreview)?.customPreview;
  const out = { page, header: preview ? JSON.parse(preview.header) : null, body: null, failed: [] };
  if (preview?.bodyGetterId) {
    const body = await send('Runtime.callFunctionOn', { objectId: preview.bodyGetterId, functionDeclaration: 'function () { return JSON.stringify(this()); }', returnByValue: true });
    out.body = body.result?.exceptionDetails ? `threw: ${body.result.exceptionDetails.text}` : JSON.parse(body.result.result.value);
  }
  out.failed = logged.flatMap((l) => l.args).map((a) => a.value).filter((v) => typeof v === 'string' && v.includes('Custom Formatter Failed'));
  ws.close();
  const pass = page.ok === true && JSON.stringify(out.header) === '["span",{},["span",{"style":"color:#994700;font-weight:bold"},"todo#t1"]," ","normal"]'
    && Array.isArray(out.body) && out.body[0] === 'table' && out.failed.length === 0;
  // The rows by name are enough to read; the whole table is long.
  if (pass) out.body = out.body.slice(2).map((row) => row[2][2]);
  return `<body data-smoke="${pass ? 'pass' : 'fail'}"><pre id="result">${JSON.stringify(out)}</pre>`;
}

const chrome = process.env.CHROME || 'google-chrome';
let handle;
let posted = null;
const server = await serve(0, { handle: (req, res) => handle?.(req, res) });
if (['ws', 'cache', 'demos'].includes(process.argv[2])) {
  posted = Promise.withResolvers();
  const hubs = { ws: ws_hubs, cache: cache_hub, demos: () => async () => false }[process.argv[2]](server);
  handle = async (req, res) => {
    if (req.url !== '/smoke-ctl/result') return hubs(req, res);
    let body = '';
    for await (const c of req) body += c;
    res.end();
    posted.resolve(body);
    return true;
  };
}
const page = { '': 'smoke/', demos: 'examples/todo/check.html', 'list-large': 'smoke/list.html?measure' }[process.argv[2] ?? ''] ?? `smoke/${process.argv[2]}.html`;
const url = `http://127.0.0.1:${server.address().port}/${page}`;
// Chrome puts a Unix socket in $TMPDIR, and a socket path over 107 bytes is
// fatal, so a long $TMPDIR (a sandbox's) is replaced by /tmp for it.
const tmp = os.tmpdir().length > 60 && fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
const profile = fs.mkdtempSync(path.join(tmp, 'gad-smoke-'));
// A shell-based Chrome launcher must inherit the short TMPDIR unchanged.
const env = { ...process.env, TMPDIR: tmp };
delete env.BASH_ENV;
// A throwaway headless profile has no credentials to fetch from the desktop keyring.
const flags = ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--password-store=basic', `--user-data-dir=${profile}`];
let dom = '';
try {
  if (process.argv[2] === 'devtools' || posted) {
    // Virtual time does not wait for WebSocket traffic, so the ws and cache
    // pages, and the demos, which time display frames, run in real time and
    // post their outcome, and the browser is ended after it.
    const args = posted ? [url] : ['--remote-debugging-port=0', 'about:blank'];
    const exited = Promise.withResolvers();
    const child = spawn(chrome, [...flags, ...args], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (s) => { stderr = (stderr + s).slice(-4096); });
    child.once('error', exited.resolve);
    child.once('exit', (code, signal) => exited.resolve(new Error(`${chrome} exited before the smoke result (${signal ?? code})\n${stderr}`)));
    const controller = new AbortController();
    const seconds = posted ? 60 : 30;
    const deadline = Promise.withResolvers();
    const timer = setTimeout(() => deadline.resolve(`<body data-smoke="timeout"><pre id="result">no result in ${seconds} s</pre>`), seconds * 1000);
    try {
      const result = posted?.promise ?? formatted(url, profile, controller.signal);
      dom = await Promise.race([result, deadline.promise, exited.promise.then((err) => { throw err; })]);
    } finally {
      clearTimeout(timer);
      controller.abort();
      child.kill();
      // The profile is removed once Chrome has exited, not while it still writes there.
      const force = setTimeout(() => child.kill('SIGKILL'), 1000);
      try { await exited.promise; } finally { clearTimeout(force); child.stderr.destroy(); }
    }
  } else {
    // Asynchronous: a blocking call would stall this process's server too.
    dom = await new Promise((resolve, reject) => {
      execFile(chrome, [...flags, '--virtual-time-budget=10000', '--dump-dom', url],
        { encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', env }, (err, stdout, stderr) => (err ? reject(new Error(`${chrome}: ${err.message}\n${stderr}`)) : resolve(stdout)));
    });
  }
} finally {
  server.closeAllConnections();
  server.close();
  // Chrome's helpers can finish a write after its main process exits.
  // Async rm re-reads the directory on retry and removes the late file too.
  await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

const state = /<body[^>]*\bdata-smoke="([^"]*)"/.exec(dom)?.[1] ?? 'missing';
const result = /<pre id="result">([\s\S]*?)<\/pre>/.exec(dom)?.[1]?.replaceAll('&quot;', '"') ?? '';
console.log(`smoke ${url}: ${state}`);
if (result) console.log(result);
process.exitCode = state === 'pass' ? 0 : 1;
