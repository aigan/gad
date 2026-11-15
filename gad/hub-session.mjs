// The source of the session docs, for a hub that tells one device from
// another. `Hub.connect({actor, device})` hands each connection to `joined`,
// which publishes the device's `session` doc and one `tab` doc for the
// connection; the close takes the tab doc away. `logout` on the session doc
// reaches every tab of the device as that doc's change. A hub given no device
// publishes nothing here.
//
// What the consumer's hub supplies: the device, a value its `device_of(req)`
// reads from the upgrade request (a cookie's), who the actor is, and
// `on_logout`, where it ends that device's login.
//
// @tt-about ses
import { Source } from './hub.mjs';

const new_id = () => globalThis.crypto.randomUUID();

/**
 * The owner of the `session` and `tab` kinds. `on_logout({device, actor})` is
 * called when a session is logged out, before the change is published; `now`
 * and `new_key` are the clock and the key maker, for tests.
 *
 * A session doc's key is made here and is never the device's value: the device
 * is a secret of its cookie, and a hub answers every `sub`.
 */
export class SessionSource extends Source {
  constructor({ owner = 'session', ver_base, on_logout = () => {}, now = Date.now, new_key = new_id } = {}) {
    super({
      owner, ver_base, kinds: ['session', 'tab'],
      authorize: {
        // Only the session's own actor, and only to log out: the built-in `set` is refused with the rest.
        session: ({ actor, name, doc }) => (name !== 'logout' ? `a session takes no ${name}`
          : doc.data.actor === actor ? true : 'not your session'),
        tab: ({ name }) => `a tab takes no ${name}`,
      },
    });
    Object.assign(this, { on_logout, now, new_key });
    this.devices = new Map(); // device → its session doc's key
    this.device_by_key = new Map(); // session key → device
    const self = this;
    this.actions = {
      session: {
        logout(params, tx) {
          if (params?.dry_run !== true) self.on_logout({ device: self.device_by_key.get(this.key), actor: this.data.actor });
          tx.set(this, { logged_out: true });
        },
      },
    };
  }

  /**
   * Takes a new connection: for one with a `device`, publishes its tab doc as
   * a member of the device's session doc, which is made at the device's first
   * connection, and names both on the connection as `session` and `tab`. A
   * connection of another actor than the session's last makes it that actor's.
   */
  joined(conn) {
    if (conn.device == null || conn.reader) return;
    const tab = { kind: 'tab', key: this.new_key() };
    let key = this.devices.get(conn.device);
    const session = key === undefined ? null : this.view('session', key);
    const changes = [];
    if (!session) {
      key = this.new_key();
      this.devices.set(conn.device, key);
      this.device_by_key.set(key, conn.device);
      changes.push({ kind: 'session', key, data: { actor: conn.actor, created: this.now(), logged_out: false }, members: [tab] });
    } else {
      changes.push({ kind: 'session', key, members: [...session.members, tab],
        ...(session.data.actor === conn.actor ? {} : { patch: { actor: conn.actor } }) });
    }
    changes.push({ ...tab, data: { session: key, actor: conn.actor, connected: this.now() } });
    conn.session = key;
    conn.tab = tab.key;
    this.commit(changes);
  }

  /** Ends everything of a closed connection: its tab doc goes, and the session doc lists it no more. */
  release(conn) {
    super.release(conn);
    if (conn.tab == null || !this.view('tab', conn.tab)) return;
    const session = this.view('session', conn.session);
    this.commit([
      { kind: 'session', key: conn.session, members: session.members.filter((m) => m.key !== conn.tab) },
      { kind: 'tab', key: conn.tab, gone: true },
    ]);
  }
}
