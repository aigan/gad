// A Gad hub for a test in another language: a `Hub` over in-memory docs, with
// a `RemoteSource` (hub-source.mjs) listening on a Unix socket for each source
// the test connects, driven by JSON lines on stdin and reporting on stdout.
// protocol/testhub.py starts it from Python; protocol/README.md, *Testing
// against a hub*, says how to use it.
//
//   node gad/test-hub.mjs '<config JSON>'
//
// The config is `{dir, docs, sources, ver_base?, owner?, build?}`. `docs` are
// the in-memory source's, `{kind, key, data}`; every actor may run the built-in
// `set` on them, since this is a test hub. Each of `sources`, `{name, actor,
// kinds}`, listens on `<dir>/<name>.sock`: `actor` is who the hub serves the
// source as when it reads, a string for proto 2 and null for proto 1, and
// `kinds` are the kinds it owns, none for a reader.
//
// Stdout's first line is `{"ready": {name: socket path}}`, once every socket
// listens. Each stdin line is one command with an `id`, answered with that id:
// `{id, commit: [changes]}` commits to the in-memory source, `{id, tab, actor?,
// send: msg}` sends a message as a tab connection of that name, opened by its
// first command, and `{id, drop: name}` ends that source's connections, as a
// hub that lost them. Every message a tab gets is reported `{tab, got}`, every
// line a source sends `{source, got}`, every line the hub sends it
// `{source, sent}`, and each change of a source's link
// `{source, state}`. The end of stdin, SIGTERM or SIGINT closes every socket,
// which removes the socket files, and ends the process.
//
// It imports no Node module by name, so gad/ stays a copy that reaches nothing
// outside itself; `net` comes from `process.getBuiltinModule` (Node 22.3).
import { Hub, Source } from './hub.mjs';
import { RemoteSource, decode, lines } from './hub-source.mjs';

/** Serves a hub as the config says. `out(event)` takes each report. Returns `{hub, command, close}`; `close()` resolves when every server closed. */
export async function serve({ dir, docs = [], sources = [], ver_base = 'test-hub', owner = 'hub:test', build = 'test-hub' }, out) {
  const net = process.getBuiltinModule('node:net');
  const kinds = [...new Set(docs.map((d) => d.kind))];
  const memory = new Source({ owner, ver_base, ver_g: docs.length ? 1 : 0, docs: docs.map((d) => ({ ver_g: 1, ...d })), kinds,
    authorize: Object.fromEntries(kinds.map((k) => [k, () => true])) });
  const remotes = new Map();
  for (const s of sources) {
    remotes.set(s.name, new RemoteSource({ kinds: s.kinds ?? [], actor: s.actor ?? null, build,
      on_state: (state) => out({ source: s.name, state }) }));
  }
  const hub = new Hub({ ver_base, build, auto: true, sources: [memory, ...remotes.values()] });
  const sockets = new Set();
  const servers = [];
  const ready = {};
  for (const [name, remote] of remotes) {
    const server = net.createServer((sock) => {
      sockets.add(sock);
      const link = remote.connect({
        send: (line) => { out({ source: name, sent: decode(line) }); sock.write(line); },
        close: () => sock.destroy(),
      });
      const split = lines((line) => {
        let msg = null;
        try { msg = decode(line); } catch { /* the remote source ends the connection for it */ }
        if (msg) out({ source: name, got: msg });
        link.receive(line);
      });
      // A line too long or not UTF-8 breaks the transport itself (source.md, Transport).
      sock.on('data', (chunk) => { try { split(chunk); } catch { sock.destroy(); } });
      sock.on('error', () => {});
      sock.on('close', () => { sockets.delete(sock); link.closed(); });
    });
    const path = `${dir}/${name}.sock`;
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
    servers.push(server);
    ready[name] = path;
  }
  out({ ready });

  const tabs = new Map();
  const tab = (name, actor) => {
    if (!tabs.has(name)) tabs.set(name, hub.connect({ actor: actor ?? `tab:${name}`, send: (msg) => out({ tab: name, got: msg }) }));
    return tabs.get(name);
  };

  /** Runs one command and returns its answer. */
  const command = (cmd) => {
    const { id } = cmd;
    try {
      if (cmd.commit) {
        const tx = memory.commit(cmd.commit);
        hub.flush();
        return { id, ver_g: tx?.ver_g ?? memory.ver_g };
      }
      if (cmd.tab) {
        tab(cmd.tab, cmd.actor).receive(cmd.send);
        return { id };
      }
      if (cmd.drop) {
        const remote = remotes.get(cmd.drop);
        if (!remote) return { id, error: `no source ${cmd.drop}` };
        const n = remote.conns.length;
        remote.close();
        return { id, dropped: n };
      }
      return { id, error: 'a command is commit, tab or drop' };
    } catch (e) {
      return { id, error: String(e?.message ?? e) };
    }
  };

  const close = () => {
    for (const remote of remotes.values()) remote.close();
    for (const sock of sockets) sock.destroy();
    return Promise.all(servers.map((s) => new Promise((resolve) => { s.close(resolve); })));
  };
  return { hub, command, close };
}

const main = process.argv[1] && import.meta.url === process.getBuiltinModule('node:url').pathToFileURL(process.argv[1]).href;
if (main) {
  const write = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
  const { command, close } = await serve(JSON.parse(process.argv[2]), write);
  let ending = false;
  const end = async () => {
    if (ending) return;
    ending = true;
    await close();
    process.exit(0);
  };
  process.on('SIGTERM', end);
  process.on('SIGINT', end);
  let held = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (text) => {
    const parts = (held + text).split('\n');
    held = parts.pop();
    for (const line of parts) {
      if (!line.trim()) continue;
      let cmd;
      try { cmd = JSON.parse(line); } catch { write({ error: `not JSON: ${line}` }); continue; }
      write(command(cmd));
    }
  });
  process.stdin.on('end', end);
}
