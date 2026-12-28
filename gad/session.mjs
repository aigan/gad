// The session and tab kinds a tab registers.
//
// @tt-about ses
import { Collection } from './collection.mjs';
import { Doc } from './doc.mjs';

/**
 * A device's session: `data` is `{actor, created, logged_out}` and `members`
 * are its tab docs. `logout()` reaches every tab of the device.
 */
export class Session extends Collection {
  static kind = 'session';

  /** Logs the device out: every tab that holds this doc sees `logged_out`. */
  logout() { return this.action('logout'); }
}

/** One connection of a device: `data` is `{session, actor, connected}`. */
export class Tab extends Doc {
  static kind = 'tab';
}
