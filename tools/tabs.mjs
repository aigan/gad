// The ten-tab measurement (gux-test's finding § 3.7, *A shared link only if
// measured*): headless Chrome opens ten tabs on one origin through its
// DevTools endpoint, each holding its own link over a WebSocket to a hub on
// this server; while the hub commits every 100 ms, each tab times `fetch`
// round trips and how long each commit took to reach it. The same run with an
// EventSource per tab is the control: it should
// stall past the browser's six connections per origin.
//
//   node tools/tabs.mjs [tabs]   $CHROME names the browser (default: google-chrome);
//                                  $TABS_FLAGS adds Chrome flags, space-separated
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serve } from './serve.mjs';
import { attach } from '../gad/hub-ws.mjs';
import { Hub, Source } from '../gad/hub.mjs';

const TABS = Number(process.argv[2] ?? 10);
const COMMITS = 20;
const chrome = process.env.CHROME || 'google-chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const quantile = (xs, q) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};
const summary = (xs) => ({ n: xs.length, median: quantile(xs, 0.5), p95: quantile(xs, 0.95), max: xs.length ? Math.max(...xs) : null });

async function run(mode) {
  const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['board'], docs: [{ kind: 'board', key: 'b', data: { t: 0 } }] });
  const streams = new Set();
  const ready = new Set();
  const reports = [];
  const all_ready = Promise.withResolvers();
  const all_reported = Promise.withResolvers();
  let first_load = null; // when the browser asked for the first tab's page
  const handle = async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/smoke/tab.html') first_load ??= Date.now();
    if (!url.pathname.startsWith('/tabs-ctl/')) return false;
    let body = '';
    for await (const c of req) body += c;
    if (url.pathname === '/tabs-ctl/sse') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.write(': open\n\n');
      streams.add(res);
      req.on('close', () => streams.delete(res));
      return true;
    }
    if (url.pathname === '/tabs-ctl/ready') { ready.add(body); if (ready.size === TABS) all_ready.resolve(); }
    if (url.pathname === '/tabs-ctl/report') { reports.push(JSON.parse(body)); if (reports.length === TABS) all_reported.resolve(); }
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    res.end('ok');
    return true;
  };
  const server = await serve(0, { handle });
  attach(server, new Hub({ ver_base: 'H1', sources: [source], auto: true }), { path: '/gad' });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const tmp = os.tmpdir().length > 60 && fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
  const profile = fs.mkdtempSync(path.join(tmp, 'gad-tabs-'));
  // A throwaway headless profile has no credentials to fetch from the desktop keyring, and Chrome
  // asks for no page while it waits for one.
  const child = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--password-store=basic',
    '--remote-debugging-port=0', ...(process.env.TABS_FLAGS ? process.env.TABS_FLAGS.split(' ') : []), `--user-data-dir=${profile}`, 'about:blank'], { env: { ...process.env, TMPDIR: tmp }, stdio: 'ignore' });
  const exited = new Promise((r) => { child.once('exit', r); child.once('error', r); });
  const close_browser = async () => {
    child.kill();
    await exited;
    await sleep(300); // Chrome's other processes outlive the main one briefly
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  // A signal that stops Node runs no `finally`. Re-raised with no listener left, it ends the script.
  const interrupted = async (signal) => {
    await close_browser();
    process.kill(process.pid, signal);
  };
  process.once('SIGINT', interrupted);
  process.once('SIGTERM', interrupted);
  try {
    let port = null;
    for (let i = 0; i < 100 && !port; i++) {
      await sleep(100);
      try { port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { /* not yet */ }
    }
    if (!port) throw new Error('Chrome opened no DevTools port');
    const t0 = Date.now();
    for (let i = 0; i < TABS; i++) {
      // One query parameter: the DevTools endpoint cuts the URL at its first `&`.
      const res = await fetch(`http://127.0.0.1:${port}/json/new?${origin}/smoke/tab.html?tab=${mode}.${i}.${COMMITS}`, { method: 'PUT' });
      if (!res.ok) throw new Error(`opening tab ${i}: ${res.status}`);
    }
    // Headless Chrome may take many seconds before its first navigation; readiness counts from it.
    const ready_in = await Promise.race([all_ready.promise.then(() => Date.now() - first_load), sleep(60_000).then(() => null)]);
    for (let n = 1; n <= COMMITS; n++) {
      const t = Date.now();
      if (mode === 'ws') source.commit([{ kind: 'board', key: 'b', data: { t } }]);
      else for (const s of streams) s.write(`data: ${JSON.stringify({ t })}\n\n`);
      await sleep(100);
    }
    await Promise.race([all_reported.promise, sleep(60_000)]);
    return {
      mode, tabs: TABS, ready: ready.size, browser_start_ms: first_load && first_load - t0, all_ready_ms: ready_in, reported: reports.length,
      ready_tab_ms: summary(reports.map((r) => r.ready_ms)),
      fetch_ms: summary(reports.flatMap((r) => r.fetches)),
      fetch_visible_ms: summary(reports.filter((r) => r.visibility === 'visible').flatMap((r) => r.fetches)),
      update_ms: summary(reports.flatMap((r) => r.updates)),
      updates: reports.reduce((a, r) => a + r.updates.length, 0),
      updates_expected: COMMITS * TABS,
      visible_tabs: reports.filter((r) => r.visibility === 'visible').length,
    };
  } finally {
    for (const s of streams) s.destroy();
    server.closeAllConnections();
    server.close();
    await close_browser();
    process.off('SIGINT', interrupted);
    process.off('SIGTERM', interrupted);
  }
}

const out = [];
for (const mode of ['ws', 'sse']) out.push(await run(mode));
console.log(JSON.stringify(out, null, 1));
const ws = out[0];
process.exitCode = ws.ready === TABS && ws.reported === TABS ? 0 : 1;
