// The hub's session docs. A SessionSource publishes one session doc per device and one tab doc
// per connection. Each panel is a tab of one laptop; it reads the device's session doc, whose
// members are the tab docs, and its own tab doc.
import { track, need } from '../../../gad/track.mjs';
import { Session, Tab } from '../../../gad/session.mjs';
import { SessionSource } from '../../../gad/hub-session.mjs';
import { make_world } from '../../lib/world.mjs';

export default function demo(stage) {
  stage.innerHTML = '<div class="row"><button id="open">Open a tab on the laptop</button></div><div class="tabs"></div>';
  let keys = 0;
  let clock = 0;
  const sessions = new SessionSource({ ver_base: 'S', new_key: () => `k${++keys}`, now: () => ++clock });
  const world = make_world({ kinds: [Session, Tab], sources: [sessions] });
  const closers = new Set();

  function open() {
    // `device` is what tells the hub that two connections are two tabs of one session.
    const tab = world.tab(`tab ${world.tabs.length + 1}`, { actor: 'user:ann', device: 'laptop' });
    const host = Object.assign(document.createElement('section'), { className: 'tab' });
    host.dataset.tab = tab.name;
    host.innerHTML = `<h4>${tab.name}</h4>
      <p>tabs in my session: <output class="count"></output> · <strong class="login"></strong></p>
      <p class="muted">my tab doc: <output class="mine"></output></p>
      <p class="row"><button class="close">Close this tab</button><button class="logout">Log out</button></p>`;
    stage.querySelector('.tabs').append(host);
    const view = track(host, () => {
      if (tab.store.net.link !== 'up') return; // the hub's welcome names this tab's two docs
      const session = tab.store.doc('session', tab.link.session_key);
      const [data, mine] = need(session.data, tab.store.doc('tab', tab.link.tab_key).data);
      host.querySelector('.count').textContent = session.members.length;
      host.querySelector('.login').textContent = data.logged_out ? 'logged out' : 'logged in';
      host.querySelector('.mine').textContent = Object.keys(mine).join(', ');
    });
    // Closing a tab closes its connection; the hub then removes its tab doc from the session.
    const close = () => { view.disconnect(); tab.link.stop(); host.remove(); closers.delete(close); };
    closers.add(close);
    host.querySelector('.close').onclick = close;
    // Logging out is an action on the session doc, so every tab that reads the doc sees it.
    host.querySelector('.logout').onclick = () => tab.store.doc('session', tab.link.session_key).logout();
  }
  stage.querySelector('#open').onclick = open;
  open();
  open();

  return () => { for (const close of [...closers]) close(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const counts = () => texts('.count').join();
  await until(() => counts() === '2,2', 'two tabs in the session');
  const two = { counts: counts(), login: texts('.login').join(), mine: text('[data-tab="tab 1"] .mine') };
  click('#open');
  await until(() => counts() === '3,3,3', 'three tabs in the session');
  click('[data-tab="tab 2"] .close');
  await until(() => counts() === '2,2', 'the closed tab gone from the session');
  const after_close = texts('h4').join();
  click('[data-tab="tab 3"] .logout');
  await until(() => texts('.login').join() === 'logged out,logged out', 'the logout in both tabs');
  const ok = two.login === 'logged in,logged in' && two.mine === 'session, actor, connected' && after_close === 'tab 1,tab 3';
  return { ok, two, after_close, login: texts('.login').join() };
}
