// Session and tab lifetime. A session doc is made at its device's first connection and is kept
// while the hub runs. A tab doc lasts as long as one connection: a tab that loses its
// connection reconnects, is welcomed again and gets a new tab doc in the same session.
import { track } from '../../../gad/track.mjs';
import { Session, Tab } from '../../../gad/session.mjs';
import { SessionSource } from '../../../gad/hub-session.mjs';
import { make_world } from '../../lib/world.mjs';

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="drop">Drop the connection</button><button id="close">Close the tab</button>
      <button id="open" disabled>Open a tab on the laptop again</button></div>
    <div class="tabs"></div>
    <p class="muted">session docs the hub's source holds: <output id="held"></output></p>`;
  let keys = 0;
  let clock = 0;
  const sessions = new SessionSource({ ver_base: 'S', new_key: () => `k${++keys}`, now: () => ++clock });
  const world = make_world({ kinds: [Session, Tab], sources: [sessions] });
  const held = () => { stage.querySelector('#held').textContent = sessions.session_key_by_device.size; };

  let tab = null;
  let view = null;
  function open() {
    tab = world.tab(`tab ${world.tabs.length + 1}`, { actor: 'user:ann', device: 'laptop' });
    const host = Object.assign(document.createElement('section'), { className: 'tab' });
    host.innerHTML = `<h4>${tab.name} · laptop</h4><p>link <strong class="link"></strong>, welcomed as <span class="actor"></span></p>
      <p class="session"></p><p class="mine"></p>`;
    stage.querySelector('.tabs').replaceChildren(host);
    const { store, link } = tab;
    view = track(host, () => {
      host.querySelector('.link').textContent = store.net.link;
      if (store.net.link !== 'up') return; // while down, the panel keeps what it last drew
      host.querySelector('.actor').textContent = link.actor;
      const session = store.doc('session', link.session_key);
      const shown = session.combined();
      if (!shown) return;
      host.querySelector('.session').textContent = `session ${session.key}, created ${session.data.created}, tabs ${shown.rows.map((row) => row.doc.key).join(' ')}`;
      host.querySelector('.mine').textContent = `my tab doc: ${link.tab_key}`;
      held();
    });
  }
  const toggle = (open_now) => { for (const id of ['drop', 'close']) stage.querySelector(`#${id}`).disabled = !open_now; stage.querySelector('#open').disabled = open_now; };
  // A lost socket: the hub removes this connection's tab doc, and the link connects again by itself.
  stage.querySelector('#drop').onclick = () => tab.drop();
  // A closed tab: no connection of the device is left. The session doc stays in the source.
  stage.querySelector('#close').onclick = () => { view.disconnect(); tab.link.stop(); stage.querySelector('.tabs').replaceChildren(); held(); toggle(false); };
  stage.querySelector('#open').onclick = () => { open(); toggle(true); };
  open();

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const seen = () => `${text('.link')} ${text('.actor')} | ${text('.session')} | ${text('.mine')} | ${text('#held')}`;
  const steps = [];
  const step = async (label, want) => { await until(() => seen() === want, label); steps.push(seen()); };
  await step('the first connection', 'up user:ann | session k2, created 1, tabs k1 | my tab doc: k1 | 1');
  click('#drop');
  await step('the same session, a new tab doc', 'up user:ann | session k2, created 1, tabs k3 | my tab doc: k3 | 1');
  click('#close');
  await until(() => text('.session') === null && text('#held') === '1', 'the tab closed');
  click('#open');
  await step('the session doc was kept', 'up user:ann | session k2, created 1, tabs k4 | my tab doc: k4 | 1');
  return { ok: steps.length === 3, steps }; // each step threw unless the panel showed exactly `want`
}
