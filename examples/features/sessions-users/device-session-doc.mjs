// A session doc per device. The hub has a SessionSource, and each connection says which device
// it comes from. Tabs of one device read one session doc; another device has its own; a
// connection that names no device gets none.
import { track } from '../../../gad/track.mjs';
import { Session, Tab } from '../../../gad/session.mjs';
import { SessionSource } from '../../../gad/hub-session.mjs';
import { make_world } from '../../lib/world.mjs';

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="laptop">Open a tab on the laptop</button>
      <button id="phone">Open a tab on the phone</button><button id="none">Open a tab with no device</button></div>
    <div class="tabs"></div>`;
  // Short keys and a counting clock, for reading. Left out, a key is a random UUID and the clock is Date.now.
  let keys = 0;
  let clock = 0;
  const sessions = new SessionSource({ ver_base: 'S', new_key: () => `k${++keys}`, now: () => ++clock });
  const world = make_world({ kinds: [Session, Tab], sources: [sessions] });

  const views = [];
  // A served hub reads the device from the request (a cookie); here the button names it.
  function open(device) {
    const tab = world.tab(`tab ${world.tabs.length + 1}`, { actor: 'user:ann', device });
    const host = Object.assign(document.createElement('section'), { className: 'tab' });
    host.dataset.device = device ?? 'none';
    host.innerHTML = `<h4>${tab.name} · ${device ?? 'no device'}</h4><p class="session">connecting</p>`;
    stage.querySelector('.tabs').append(host);
    views.push(track(host, () => {
      // The hub names this tab's session doc in welcome; the link keeps the key as link.session_key.
      if (tab.store.net.link !== 'up') return;
      const line = host.querySelector('.session');
      if (tab.link.session_key === null) { line.textContent = 'no session doc'; return; }
      // From here it is a doc like any other: this draw runs again whenever it changes.
      const session = tab.store.doc('session', tab.link.session_key);
      const shown = session.combined(); // its members are the device's open tabs
      if (!shown) return;
      const { actor, created, logged_out } = session.data;
      line.textContent = `session ${session.key}: actor ${actor}, created ${created}, logged_out ${logged_out}, tabs ${shown.rows.length}`;
    }));
  }
  for (const device of ['laptop', 'phone', 'none']) stage.querySelector(`#${device}`).onclick = () => open(device === 'none' ? null : device);
  open('laptop');

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, texts, until }) {
  const of = (device) => texts(`[data-device="${device}"] .session`);
  const LAPTOP = (n) => `session k2: actor user:ann, created 1, logged_out false, tabs ${n}`;
  await until(() => of('laptop').join() === LAPTOP(1), 'the laptop session');
  click('#laptop');
  await until(() => of('laptop').join('|') === [LAPTOP(2), LAPTOP(2)].join('|'), 'two tabs in one session doc');
  click('#phone');
  await until(() => /^session k5: actor user:ann, created \d+, logged_out false, tabs 1$/.test(of('phone')[0] ?? ''), 'the phone session');
  click('#none');
  await until(() => of('none')[0] === 'no session doc', 'a tab with no session');
  const saw = { laptop: of('laptop'), phone: of('phone'), none: of('none') };
  const ok = saw.laptop.join('|') === [LAPTOP(2), LAPTOP(2)].join('|') && saw.phone.join() === 'session k5: actor user:ann, created 4, logged_out false, tabs 1'
    && saw.none.join() === 'no session doc';
  return { ok, ...saw };
}
