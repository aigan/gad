// The session docs: a hub with a SessionSource publishes one session doc per
// device and one tab doc per connection of it, names both in `welcome`, and a
// logout in one tab reaches the device's other tabs over their links. A
// connection given no device is welcomed as before and makes no doc.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Store } from '../gad/store.mjs';
import { Hub, Source } from '../gad/hub.mjs';
import { SessionSource } from '../gad/hub-session.mjs';
import { Link } from '../gad/link.mjs';
import { Session, Tab } from '../gad/session.mjs';
import { replay } from '../protocol/replay.mjs';
import { in_memory, until } from './support/link.mjs';
import { client, serve_hub } from './support/ws.mjs';

// @tt-exercises gad/memory-source.mjs

const links = [];
afterEach(() => { for (const l of links.splice(0)) l.stop(); });

function world_of(options = {}) {
  const sessions = new SessionSource({ ver_base: 'S', ...options });
  const boards = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [{ kind: 'board', key: 'b', data: { n: 0 } }] });
  const hub = new Hub({ ver_base: 'H1', sources: [boards, sessions], auto: true });
  return { sessions, hub: () => hub };
}

// A tab: a store with its link, holding its device's session doc once the hub has named it.
async function tab(w, { actor = 'user:ann', device = 'cookie-1' } = {}) {
  const store = new Store().register(Session, Tab);
  const net = in_memory(w.hub, { actor, device });
  const link = new Link({ store, transport: net.transport, retry_ms: 1 });
  links.push(link);
  link.start();
  await until(() => link.actor !== null, 'the welcome');
  const session = link.session_key === null ? null : store.peek('session', link.session_key);
  if (session) {
    link.sub(session);
    await until(() => session.live && session.members !== undefined, 'the session doc');
  }
  return { store, link, session, conn: net.conns.at(-1) };
}

const keys = (session) => session.members.map((m) => m.key).sort();

describe('the session docs of a hub that tells devices apart', () => {
  it('two connections of one actor and device are two tabs in one session doc', async () => {
    const w = world_of({ now: () => 1000 });
    const a = await tab(w);
    const b = await tab(w);
    assert.equal(a.link.session_key, b.link.session_key, 'one session for the device');
    assert.notEqual(a.link.tab_key, b.link.tab_key);
    assert.notEqual(a.link.session_key, 'cookie-1', 'the key is not the device\'s secret');
    await until(() => a.session.members.length === 2, 'both tabs in the first tab\'s session doc');
    assert.deepEqual(keys(a.session), [a.link.tab_key, b.link.tab_key].sort());
    assert.deepEqual(keys(b.session), keys(a.session));
    assert.deepEqual(a.session.data, { actor: 'user:ann', created: 1000, logged_out: false });
    const mine = b.store.peek('tab', b.link.tab_key);
    await until(() => mine.data !== undefined, 'the tab doc, pushed as a member');
    assert.deepEqual(mine.data, { session: b.link.session_key, actor: 'user:ann', connected: 1000 });

    b.conn.close();
    await until(() => a.session.members.length === 1, 'the closed tab gone from the session doc');
    assert.deepEqual(keys(a.session), [a.link.tab_key]);
    assert.equal(w.sessions.view('tab', b.link.tab_key), undefined);
  });

  it('a logout in one tab reaches the other tab of the device without a reload', async () => {
    const out = [];
    const w = world_of({ on_logout: (who) => out.push(who) });
    const a = await tab(w);
    const b = await tab(w);
    const other = await tab(w, { actor: 'user:bo', device: 'cookie-2' });
    await a.session.logout();
    await until(() => b.session.data.logged_out === true, 'the logout in the second tab');
    assert.equal(a.session.data.logged_out, true);
    assert.equal(other.session.data.logged_out, false, 'another device is another session');
    assert.deepEqual(out, [{ device: 'cookie-1', actor: 'user:ann' }]);
  });

  it('a logout reaches the device\'s other tabs, on every hub, before the end of a tab too slow to take it', async () => {
    const sessions = new SessionSource({ ver_base: 'S', now: () => 1000 });
    const [hub, other] = ['H1', 'H2'].map((ver_base) => new Hub({ ver_base, sources: [sessions], max_buffered: 1000 }));
    let unsent = 0;
    const connect = (on, io) => on.connect({ actor: 'user:ann', device: 'cookie-1', ...io });
    const slow = connect(hub, { send() {}, buffered: () => unsent });
    const tabs = [connect(hub), connect(other)];
    const sub = { type: 'sub', id: 1, kind: 'session', key: slow.session };
    for (const conn of [slow, ...tabs]) { conn.receive(sub); await conn.hub.flush(); conn.take(); }
    const { ver_g } = sessions;
    unsent = 1001;
    await sessions.run('logout', 'session', slow.session, {}, { actor: 'user:ann' });
    assert.equal(slow.closed, true);
    await new Promise((r) => setTimeout(r, 0));
    const members = tabs.map((conn) => ({ kind: 'tab', key: conn.tab }));
    for (const conn of tabs) {
      const sent = conn.take().map((m) => [m.ver_g, m.changes.find((c) => c.kind === 'session')]);
      assert.deepEqual(sent, [
        [ver_g + 1, { kind: 'session', key: slow.session, data: { actor: 'user:ann', created: 1000, logged_out: true }, by: 'user:ann' }],
        [ver_g + 2, { kind: 'session', key: slow.session, members }],
      ]);
    }
  });

  it('a dry run of logout ends no login and leaves the session logged in', async () => {
    const out = [];
    const w = world_of({ on_logout: (who) => out.push(who) });
    const a = await tab(w);
    await a.session.action('logout', { dry_run: true });
    assert.deepEqual(out, []);
    assert.equal(w.sessions.view('session', a.link.session_key).data.logged_out, false);
  });

  // story: sessions-users-capabilities#session-lifetime
  it('a device that returns after its last tab closed finds its session as it was', async () => {
    const w = world_of();
    const a = await tab(w);
    const key = a.link.session_key;
    await a.session.logout();
    a.link.stop();
    await until(() => w.sessions.view('session', key).members.length === 0, 'the session doc left with no tab');
    const b = await tab(w);
    assert.equal(b.link.session_key, key);
    assert.equal(b.session.data.logged_out, true);
    assert.deepEqual(keys(b.session), [b.link.tab_key]);
  });

  // story: sessions-users-capabilities#login-logout-and-synchronised-login-state
  it('a login after a logout reads logged in under a new device value', async () => {
    const w = world_of();
    const before = await tab(w);
    await before.session.logout();
    const after = await tab(w, { device: 'cookie-2' });
    assert.notEqual(after.link.session_key, before.link.session_key);
    assert.equal(after.session.data.logged_out, false);
    assert.equal(before.session.data.logged_out, true, 'the tab still connected keeps the old session');
  });

  it('refuses another actor\'s logout and every other action', async () => {
    const w = world_of();
    const a = await tab(w);
    const bo = await tab(w, { actor: 'user:bo', device: 'cookie-2' });
    const theirs = bo.store.peek('session', a.link.session_key);
    bo.link.sub(theirs);
    await until(() => theirs.live, 'bo holding ann\'s session doc');
    await assert.rejects(theirs.action('logout'), { class: 'denied', why: 'not your session' });
    await assert.rejects(a.session.action('set', { logged_out: true }), { class: 'denied', why: 'a session takes no set' });
    const mine = a.store.peek('tab', a.link.tab_key);
    await until(() => mine.data !== undefined, 'the tab doc');
    await assert.rejects(mine.action('set', { actor: 'user:bo' }), { class: 'denied', why: 'a tab takes no set' });
    assert.equal(a.session.data.logged_out, false);
  });

  it('a device whose next connection is another actor\'s keeps its session, under that actor', async () => {
    const w = world_of();
    const a = await tab(w);
    const b = await tab(w, { actor: 'user:bo' });
    assert.equal(b.link.session_key, a.link.session_key);
    await until(() => a.session.data.actor === 'user:bo', 'the new actor in the first tab');
  });

  it('a connection given no device is welcomed as before and makes no doc', async () => {
    const w = world_of();
    const conn = w.hub().connect({ actor: 'user:ann' });
    assert.deepEqual(conn.out, [{ type: 'welcome', ver_base: 'H1', build: 'dev', actor: 'user:ann' }]);
    assert.equal(w.sessions.docs.size, 0);
    conn.close();
    assert.equal(w.sessions.ver_g, 0, 'nothing committed at its close');
  });

  it('the welcome that names a session passes the reference replayer, and half of one does not', () => {
    const w = world_of();
    const conn = w.hub().connect({ actor: 'user:ann', device: 'cookie-1' });
    const [welcome] = conn.out;
    assert.deepEqual(Object.keys(welcome).sort(), ['actor', 'build', 'session', 'tab', 'type', 'ver_base']);
    const run = (msg) => replay({ steps: [{ event: 'connect' }, { from: 'server', msg }], start: { build: 'dev' } });
    assert.equal(run(welcome).violation, null);
    const half = { ...welcome };
    delete half.tab;
    assert.equal(run(half).violation?.code, 'shape');
  });

  it('the bridge asks device_of for each upgrade\'s device', async (t) => {
    const sessions = new SessionSource({ ver_base: 'S' });
    const s = await serve_hub(t, { ws: { device_of: (req) => new URL(req.url, 'http://x').searchParams.get('d') }, hub: { sources: [sessions] } });
    const one = client(`${s.url}?d=cookie-1`);
    const two = client(`${s.url}?d=cookie-1`);
    const none = client(s.url);
    const [[w1], [w2], [w0]] = await Promise.all([one, two, none].map((c) => c.until((g) => g.length > 0, 'the session welcome')));
    assert.equal(w1.session, w2.session);
    assert.notEqual(w1.tab, w2.tab);
    assert.equal('session' in w0, false);
    for (const c of [one, two, none]) { c.ws.close(); await c.closed; }
  });
});
