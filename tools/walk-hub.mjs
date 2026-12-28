#!/usr/bin/env node
// In the local .tt-quality/config.yaml, declare under commands:
//   walk-hub: tools/walk-hub.mjs
// Run with tree-command walk-hub and a private workdir for the source socket.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { serve } from '../gad/test-hub.mjs';
import { encode } from '../gad/hub-source.mjs';
import { attach } from '../gad/hub-ws.mjs';
import { SessionSource } from '../gad/hub-session.mjs';

if (!process.env.TT_WORK_DIR) throw new Error('walk-hub needs a workdir');
// The absolute workdir can exceed the Unix socket path limit.
process.chdir(process.env.TT_WORK_DIR);
const dir = '.';
const deadline = AbortSignal.timeout(5000);
const ready = Promise.withResolvers();
const { hub, command, close } = await serve({ dir, sources: [{ name: 'r', kinds: ['board'] }] }, (event) => {
  if (event.state === 'up') ready.resolve();
  if (event.got?.type === 'welcome') console.log(event.tab, event.got.actor);
});
const source = connect(`${dir}/r.sock`);
const server = createServer();
const sessions = new SessionSource({ ver_base: 'sessions' });
hub.add(sessions);
const bridge = attach(server, hub, { device_of: () => 'device' });
try {
  await once(source, 'connect', { signal: deadline });
  source.resume();
  source.write(encode({ type: 'welcome', ver_base: 'r1', actor: 'hub', build: 's', proto: 2, owner: 'source:r' }));
  await Promise.race([ready.promise, once(deadline, 'abort').then(() => deadline.throwIfAborted())]);
  const send = { type: 'viewed', kind: 'board', key: 'one' };
  command({ id: 1, tab: 'ann', actor: 'user:ann', send });
  command({ id: 2, tab: 'bo', send });
  console.log('source up, dropped', command({ id: 3, drop: 'r' }).dropped);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening', { signal: deadline });
  const url = `ws://127.0.0.1:${server.address().port}/gad`;
  const tab = new WebSocket(url);
  const [welcome] = await once(tab, 'message', { signal: deadline });
  console.log('WebSocket', JSON.parse(welcome.data).type, 'devices', sessions.session_key_by_device.size);
  tab.close();
  await once(tab, 'close', { signal: deadline });
  const before = hub.conns.size;
  sessions.joined = () => { throw new Error('simulated join failure'); };
  const [failure] = await once(new WebSocket(url), 'close', { signal: deadline });
  console.log('failed join closed', failure.code, 'extra connections', hub.conns.size - before);
} finally {
  source.destroy();
  server.close();
  await bridge.stop({ timeout: 1500 });
  await close();
}
