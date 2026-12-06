// The docs a list of sessions would draw. A hub with a SessionSource publishes one session doc
// per device, whose members are tab docs, one per open connection. This tab reads its own
// device's session and lists the tabs; no page of Gad's lists every session.
import { track } from '../../../gad/track.mjs';
import { Session, Tab } from '../../../gad/session.mjs';
import { SessionSource } from '../../../gad/hub-session.mjs';
import { make_world } from '../../lib/world.mjs';
import { h } from '../../lib/h.mjs';

export default function demo(stage) {
  stage.innerHTML = `
    <p class="muted">session <output id="session"></output> of <output id="actor"></output>, as its first tab sees it:</p>
    <ul id="tabs"></ul>
    <div class="row"><button id="open">Open another tab on this device</button><button id="close">Close the newest tab</button></div>`;
  let keys = 0;
  let clock = 0;      // short keys and a counting clock, so the list reads easily
  const sessions = new SessionSource({ ver_base: 'S', new_key: () => `k${++keys}`, now: () => ++clock });
  const world = make_world({ kinds: [Session, Tab], sources: [sessions] });
  const open = () => world.tab(`tab ${world.tabs.length + 1}`, { actor: 'user:ann', device: 'laptop' });
  const first = open();

  const host = stage.querySelector('#tabs');
  const view = track(host, () => {
    if (first.store.net.link !== 'up') return;      // the hub's welcome names this tab's session and tab doc
    const session = first.store.doc('session', first.link.session_key);
    const rows = session.combined()?.rows;
    if (!rows || !session.data) return;
    stage.querySelector('#session').textContent = session.key;
    stage.querySelector('#actor').textContent = session.data.actor;
    host.replaceChildren(...rows.filter((row) => row.doc.data).map(({ doc }) =>
      h('li', {}, `tab ${doc.key}, connected at ${doc.data.connected}${doc.key === first.link.tab_key ? ' (this tab)' : ''}`)));
  });

  const more = [];
  stage.querySelector('#open').onclick = () => more.push(open());
  stage.querySelector('#close').onclick = () => more.pop()?.link.stop();   // the hub removes a closed connection's tab doc
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const now = () => texts('#tabs li').join(' | ');
  const count = (n) => until(() => texts('#tabs li').length === n && now(), `${n} tab docs`);
  const saw = { one: await count(1), session: `${text('#session')} of ${text('#actor')}` };
  click('#open'); click('#open');
  saw.three = await count(3);
  click('#close');
  saw.two = await count(2);
  const ok = saw.one === 'tab k1, connected at 2 (this tab)' && saw.session === 'k2 of user:ann'
    && saw.three === 'tab k1, connected at 2 (this tab) | tab k3, connected at 3 | tab k4, connected at 4' && saw.two === 'tab k1, connected at 2 (this tab) | tab k3, connected at 3';
  return { ok, ...saw };
}
