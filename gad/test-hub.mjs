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
// kinds}`, listens on `<dir>/<name>.sock`, a path of at most 107 bytes on Linux
// and 103 elsewhere, over which `serve` rejects: `actor` is who the hub serves the
// source as when it reads, a string for proto 2 and null for proto 1, and
// `kinds` are the kinds it owns, none for a reader.
//
// Stdout's first line is `{"ready": {name: socket path}}`, once every socket
// listens. Each stdin line is one command with an `id`, answered with that id:
// `{id, commit: [changes]}` commits to the in-memory source, `{id, tab, actor?,
// send: msg}` sends a message as a tab connection of that name, opened by its
// first command; a send to one the hub closed is answered with an error.
// `{id, drop: name}` ends that source's connections, as a hub that lost them.
// Every message a tab gets is reported `{tab, got}`, the hub closing its
// connection `{tab, closed: {code, why}}`, every line a source sends
// `{source, got}`, every line the hub sends it `{source, sent}`, and each change
// of a source's link `{source, state}`. The end of stdin, SIGTERM or SIGINT
// closes every socket, which removes the socket files, and ends the process. A
// stdin line over 16 MiB or not UTF-8 is reported `{error}` and ends it the same
// way.
//
// It imports no Node module by name, so gad/ stays a copy that reaches nothing
// outside itself; `net` comes from `process.getBuiltinModule` (Node 22.3).
import { Hub, Source } from './hub.mjs';
import { RemoteSource, decode, encode, line_splitter } from './hub-source.mjs';

/** @typedef {{ destroy: () => unknown }} Socket what `close` needs of each open connection */
/** @typedef {import('./hub-common.mjs').Connection} Connection */
/** @typedef {import('./hub-common.mjs').Kind} Kind */
/** @typedef {import('./hub-common.mjs').Actor} Actor */
/** One stdin command, as the header describes it.
 *  @typedef {{id: number | string, commit?: import('./hub-common.mjs').Change[],
 *    tab?: string, actor?: Actor, send?: object, drop?: string}} Command */

/** Serves a hub as the config says. `out(event)` takes each report. Returns `{hub, command, close}`; `close()` resolves when every server closed.
 *  @param {{dir: string, docs?: NonNullable<import('./memory-source.mjs').SourceOptions['docs']>,
 *    sources?: {name: string, actor?: Actor | null, kinds?: Kind[]}[],
 *    ver_base?: string, owner?: string, build?: string}} config
 *  @param {(event: object) => void} out */
export async function serve({ dir, docs = [], sources = [], ver_base = 'test-hub', owner = 'hub:test', build = 'test-hub' }, out) {
  const net = process.getBuiltinModule('node:net');
  const memory = new Source({ owner, ver_base, ver_g: docs.length ? 1 : 0, docs: docs.map((d) => ({ ver_g: 1, ...d })) });
  /** Lets every actor act on each kind the in-memory source holds. Run again after a commit, which may add a kind. */
  const allow_all = () => { memory.authorize = Object.fromEntries([...memory.kinds].map((k) => [k, () => true])); };
  allow_all();
  /** @type {Map<string, RemoteSource>} */
  const remotes = new Map();
  for (const s of sources) {
    remotes.set(s.name, new RemoteSource({ kinds: s.kinds ?? [], actor: s.actor ?? null, build,
      on_state: (state) => out({ source: s.name, state }) }));
  }
  const hub = new Hub({ ver_base, build, auto: true, sources: [memory, ...remotes.values()] });
  /** @type {Set<Socket>} */
  const sockets = new Set();
  const servers = [];
  /** Each source's socket path. No prototype, so that any name, `__proto__` too, is an entry.
   *  @type {Record<string, string>} */
  const ready = Object.create(null);
  const close = () => {
    for (const remote of remotes.values()) remote.close();
    for (const sock of sockets) sock.destroy();
    return Promise.all(servers.map((s) => new Promise((resolve) => { s.close(resolve); })));
  };
  for (const [name, remote] of remotes) {
    const server = net.createServer((sock) => {
      sockets.add(sock);
      const link = remote.connect({
        send: (line) => { out({ source: name, sent: decode(line) }); sock.write(line); },
        close: () => sock.destroy(),
      });
      const report = line_splitter((line) => {
        let msg = null;
        try { msg = decode(line); } catch { /* the remote source ends the connection for it */ }
        if (msg) out({ source: name, got: msg });
      });
      // The link takes the bytes, not the lines: each chunk of a long line shows that the source is alive.
      // They go a line at a time, so that each line is reported before what the hub does with it.
      const receive = (/** @type {Uint8Array} */ chunk) => {
        for (let from = 0; from < chunk.length;) {
          const at = chunk.indexOf(10, from);
          const part = chunk.subarray(from, at < 0 ? chunk.length : at + 1);
          report(part);
          link.receive_bytes(part);
          from += part.length;
        }
      };
      // A line too long or not UTF-8 breaks the transport itself (source.md, Transport).
      sock.on('data', (chunk) => { try { receive(chunk); } catch { sock.destroy(); } });
      sock.on('error', () => {});
      sock.on('close', () => { sockets.delete(sock); link.closed(); });
    });
    const path = `${dir}/${name}.sock`;
    try {
      // Node cuts a longer path short without an error, and listens under another name than the one reported.
      const max = process.platform === 'linux' ? 107 : 103;
      if (new TextEncoder().encode(path).length > max) {
        throw Object.assign(new Error(`the socket path ${path} is over the limit of ${max} bytes`), { code: 'ENAMETOOLONG' });
      }
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
    } catch (e) {
      await close(); // the caller gets no close() to call, and the servers already listening would stay open
      throw e;
    }
    servers.push(server);
    ready[name] = path;
  }
  out({ ready });

  /** @type {Map<string, Connection>} */
  const tabs = new Map();
  const tab = (/** @type {{name: string, actor?: Actor}} */ { name, actor }) => {
    if (!tabs.has(name)) {
      tabs.set(name, hub.connect({ actor: actor ?? /** @type {Actor} */ (`tab:${name}`), send: (msg) => out({ tab: name, got: msg }),
        on_close: (code, why) => out({ tab: name, closed: { code, why } }) }));
    }
    return /** @type {Connection} */ (tabs.get(name));
  };

  const unknown_command = 'a command is commit, tab or drop';
  /** Runs one command and returns its answer. */
  const command = (/** @type {Command | null} */ cmd) => {
    // A stdin line may be `null`, the one JSON value with no fields to read.
    if (cmd === null) return { error: unknown_command };
    const { id } = cmd;
    try {
      if (cmd.commit) {
        const tx = memory.commit(cmd.commit);
        allow_all();
        hub.flush();
        return { id, ver_g: tx?.ver_g ?? memory.ver_g };
      }
      if (cmd.tab) {
        const conn = tab({ name: cmd.tab, actor: cmd.actor });
        // The hub drops what a closed connection sends.
        if (conn.closed) return { id, error: `the hub closed tab ${cmd.tab}` };
        conn.receive(cmd.send);
        return { id };
      }
      if (cmd.drop) {
        const remote = remotes.get(cmd.drop);
        if (!remote) return { id, error: `no source ${cmd.drop}` };
        const n = remote.conns.length;
        remote.close();
        return { id, dropped: n };
      }
      return { id, error: unknown_command };
    } catch (e) {
      return { id, error: String(e?.message || e) };
    }
  };

  return { hub, command, close };
}

// import.meta.url has symlinks resolved and argv[1] does not. Under `node -e`, argv[1] need not be a file.
const fs = process.getBuiltinModule('node:fs');
const main = process.argv[1] && fs.existsSync(process.argv[1])
  && import.meta.url === process.getBuiltinModule('node:url').pathToFileURL(fs.realpathSync(process.argv[1])).href;
if (main) {
  const write = (event) => process.stdout.write(encode(event));
  const { command, close } = await serve(JSON.parse(process.argv[2]), write);
  let ending = false;
  const end = async () => {
    if (ending) return;
    ending = true;
    await close();
    // A pipe is written asynchronously, and exiting drops what is still queued.
    process.stdout.write('', () => process.exit(0));
  };
  process.on('SIGTERM', end);
  process.on('SIGINT', end);
  const run = (/** @type {string} */ line) => {
    if (!line.trim()) return;
    let cmd;
    try { cmd = JSON.parse(line); } catch { write({ error: `not JSON: ${line}` }); return; }
    write(command(cmd));
  };
  const push = line_splitter((line) => run(line.slice(0, -1)));
  /** Runs the commands that end in `chunk`. A line `line_splitter` refuses is reported and ends the process. */
  const feed = (/** @type {Uint8Array} */ chunk) => {
    try { push(chunk); } catch (e) {
      write({ error: e.message });
      process.stdin.destroy();
      end();
    }
  };
  process.stdin.on('data', feed);
  // The last line may end without a line feed; after one that did, this adds an empty line, which `run` skips.
  process.stdin.on('end', () => { feed(Uint8Array.of(10)); end(); });
}
