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
// Nothing sets `logged_out` back: a device value keeps its session doc for as
// long as the hub's process lives. At a login after a logout, give the device a
// new value in your login's response. A tab still connected keeps the old doc
// until it connects again, as after a reload.
//
// @tt-about ses
import { Source } from './hub.mjs';

/** @typedef {import('./hub-common.mjs').Actor} Actor */
/** @typedef {import('./hub-common.mjs').Connection} Connection */
/** @typedef {import('./hub-common.mjs').Key} Key */
/** @typedef {import('./hub-common.mjs').Kind} Kind */

const SESSION = /** @type {Kind} */ ('session');
const TAB = /** @type {Kind} */ ('tab');
const new_id = () => /** @type {Key} */ (globalThis.crypto.randomUUID());

/**
 * The owner of the `session` and `tab` kinds. `on_logout({device, actor})` is
 * called when a session is logged out, before the change is published; `now`
 * and `new_key` are the clock and the key maker, for tests.
 *
 * A session doc's key is made here and is never the device's value: the device
 * is a secret of its cookie, and a hub answers every `sub`.
 */
export class SessionSource extends Source {
  /**
   * @param {{owner?: string, ver_base: string, on_logout?: (ended: {device: unknown, actor: Actor}) => void,
   *   now?: () => number, new_key?: () => Key}} options
   */
  constructor({ owner = 'session', ver_base, on_logout = () => {}, now = Date.now, new_key = new_id }) {
    super({
      owner, ver_base, kinds: [SESSION, TAB],
      authorize: {
        // Only the session's own actor, and only to log out: the built-in `set` is refused with the rest.
        session: ({ actor, name, doc }) => (name !== 'logout' ? `a session takes no ${name}`
          : doc.data.actor === actor ? true : 'not your session'),
        tab: ({ name }) => `a tab takes no ${name}`,
      },
    });
    this.on_logout = on_logout;
    this.now = now;
    this.new_key = new_key;
    this.session_key_by_device = /** @type {Map<unknown, Key>} */ (new Map());
    const self = this;
    this.actions = {
      session: {
        logout(params, tx) {
          if (params?.dry_run !== true) {
            const device = [...self.session_key_by_device].find(([, key]) => key === this.key)?.[0];
            self.on_logout({ device, actor: this.data.actor });
          }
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
   *
   * @param {Connection} conn
   */
  joined(conn) {
    if (conn.device == null || conn.reader) return;

    const tab = { kind: TAB, key: this.new_key() };
    let key = this.session_key_by_device.get(conn.device);
    const session = key === undefined ? null : this.view(SESSION, key);
    let session_change;
    if (!session) {
      key = this.new_key();
      this.session_key_by_device.set(conn.device, key);
      session_change = { data: { actor: conn.actor, created: this.now(), logged_out: false }, members: [tab] };
    } else {
      session_change = { members: [...session.members, tab],
        ...(session.data.actor === conn.actor ? {} : { patch: { actor: conn.actor } }) };
    }

    conn.session = key;
    conn.tab = tab.key;
    this.commit([
      { kind: SESSION, key, ...session_change },
      { ...tab, data: { session: key, actor: conn.actor, connected: this.now() } },
    ]);
  }

  /**
   * Ends everything of a closed connection: its tab doc goes, and the session doc lists it no more.
   *
   * @param {Connection} conn
   */
  release(conn) {
    super.release(conn);
    if (conn.tab == null || !this.view(TAB, conn.tab)) return;
    const session = this.view(SESSION, conn.session);
    this.commit([
      { kind: SESSION, key: conn.session, members: session.members.filter((m) => m.key !== conn.tab) },
      { kind: TAB, key: conn.tab, gone: true },
    ]);
  }
}
