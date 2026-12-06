// Step 15: sessions. The hub gets a SessionSource, and every connection says which device it
// comes from. The hub then publishes one session doc per device, whose members are that
// device's open tabs, and logging out is an action on that doc.
import { Doc } from '../../gad/doc.mjs';
import { track, need } from '../../gad/track.mjs';
import { Session, Tab } from '../../gad/session.mjs';
import { SessionSource } from '../../gad/hub-session.mjs';
import { make_world } from '../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div class="row">
      <button id="more">Ann opens another tab on her laptop</button>
      <button id="close" disabled>Ann closes her newest tab</button>
    </div>
    <div class="tabs"></div>`;

  // The source of the session and tab docs, beside the source that owns the items. on_logout
  // is where a real hub ends the device's login. The short keys are for reading; leave new_key
  // out and each key is a random UUID.
  let keys = 0;
  const sessions = new SessionSource({ ver_base: 'S', new_key: () => `k${++keys}`,
    on_logout: ({ device, actor }) => log(`on_logout: ${actor} on ${device}`) });
  const world = make_world({ kinds: [Item, Session, Tab], sources: [sessions],
    docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk', done: false } }] });

  // Opens a tab on a device and draws its session. A served hub asks the device_of(req) you
  // give it, which answers with a cookie's value; here the tab names its device.
  function open(name, device) {
    const tab = world.tab(name, { actor: `user:${name.split(' ')[0]}`, device });
    const host = document.createElement('section');
    host.className = 'tab';
    host.dataset.tab = name;
    host.innerHTML = `<h4>${name} · ${device}</h4>
      <p><span class="who"></span>: <strong class="status">connecting</strong></p>
      <p class="muted">tabs on this device: <output class="count"></output> <span class="keys"></span></p>
      <p class="value item"></p>
      <button>Log out</button>`;
    stage.querySelector('.tabs').append(host);
    // The hub names this tab's session doc when the link comes up. link.session_key is a plain
    // property, so the draw reads store.net.link first: that is what runs it again.
    const session = () => tab.store.doc('session', tab.link.session_key);
    const view = track(host, () => {
      if (tab.store.net.link !== 'up') return;
      const shown = session().combined(); // a session is a collection: one row per open tab
      if (!shown) return;
      const { actor, logged_out } = session().data;
      host.querySelector('.who').textContent = actor;
      host.querySelector('.status').textContent = logged_out ? 'logged out' : 'logged in';
      host.querySelector('.count').textContent = shown.rows.length;
      const mark = (key) => (key === tab.link.tab_key ? `${key} (this tab)` : key);
      host.querySelector('.keys').textContent = shown.rows.map((row) => mark(row.doc.key)).join(', ');
      host.querySelector('button').disabled = logged_out;
      // What logged out means on screen is the page's choice. This page stops showing the list.
      host.querySelector('.item').textContent = logged_out ? '' : `☐ ${need(tab.store.doc('item', 'i1').data)[0].name}`;
    });
    host.querySelector('button').onclick = () => session().logout();
    // Closing a tab closes its connection; the hub then takes its tab doc out of the session.
    return () => { view.disconnect(); tab.link.stop(); host.remove(); };
  }

  const closers = [open('ann', 'laptop'), open('bo', 'phone')];
  const extra = [];
  const more = stage.querySelector('#more');
  const close = stage.querySelector('#close');
  more.onclick = () => { extra.push(open(`ann ${extra.length + 2}`, 'laptop')); close.disabled = false; };
  close.onclick = () => { extra.pop()(); close.disabled = !extra.length; };

  return () => { for (const undo of [...closers, ...extra]) undo(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep, lines }) {
  const seen = () => Object.fromEntries([...stage.querySelectorAll('.tab')].map((host) =>
    [host.dataset.tab, `${text(host.querySelector('.who'))} ${text(host.querySelector('.status'))} ${text(host.querySelector('.count'))} ${text(host.querySelector('.item'))}`.trim()]));
  const steps = [];
  const step = async (label, want) => {
    const is = () => JSON.stringify(seen()) === JSON.stringify(want);
    await until(is, label);
    await sleep(120);
    steps.push({ label, ok: is(), saw: seen() });
  };
  const IN = (n) => `user:ann logged in ${n} ☐ Milk`;
  const BO = 'user:bo logged in 1 ☐ Milk';

  await step('one session per device, one tab each', { ann: IN(1), bo: BO });
  click('#more');
  await step('a second tab on the laptop joins ann\'s session', { ann: IN(2), bo: BO, 'ann 2': IN(2) });
  click('#more');
  await step('a third', { ann: IN(3), bo: BO, 'ann 2': IN(3), 'ann 3': IN(3) });
  const this_tab = [...stage.querySelectorAll('.keys')].map((k) => (k.textContent.match(/\(this tab\)/g) ?? []).length);
  click('#close');
  await step('closing a tab takes it out of the session', { ann: IN(2), bo: BO, 'ann 2': IN(2) });
  click(stage.querySelector('[data-tab="ann 2"] button'));
  await step('logout reaches every tab of the laptop, and not the phone', { ann: 'user:ann logged out 2', bo: BO, 'ann 2': 'user:ann logged out 2' });
  const logged = lines();
  click('#more');
  // Every word the late tab's status shows, to see that it never says "logged in".
  const late = stage.querySelector('[data-tab="ann 3"] .status');
  const said = [late.textContent];
  const watch = new MutationObserver(() => said.push(late.textContent));
  watch.observe(late, { childList: true, characterData: true, subtree: true });
  await step('a tab opened on the laptop afterwards is logged out too', { ann: 'user:ann logged out 3', bo: BO, 'ann 2': 'user:ann logged out 3', 'ann 3': 'user:ann logged out 3' });
  watch.disconnect();
  const ok = steps.every((s) => s.ok) && this_tab.join() === '1,1,1,1' && said.join() === 'connecting,logged out'
    && logged.join('|') === 'on_logout: user:ann on laptop' && lines().length === 1;
  return { ok, steps, this_tab, said, logged };
}
