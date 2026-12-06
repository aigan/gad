// Logout reaches every tab of the device. Ann has two tabs on her laptop and one on her phone;
// bo has a tab of his own that also reads the laptop's session doc. Logging out is an action
// on the session doc, so every tab that reads the doc sees it.
import { track } from '../../../gad/track.mjs';
import { Session, Tab } from '../../../gad/session.mjs';
import { SessionSource } from '../../../gad/hub-session.mjs';
import { make_world } from '../../lib/world.mjs';

export default function demo(stage, { log }) {
  stage.innerHTML = '<div class="tabs"></div>';
  // on_logout is where a served hub ends the device's login. Gad calls it and closes no connection.
  let keys = 0;
  const sessions = new SessionSource({ ver_base: 'S', new_key: () => `k${++keys}`,
    on_logout: ({ device, actor }) => log(`on_logout: ${actor} on ${device}`) });
  const world = make_world({ kinds: [Session, Tab], sources: [sessions] });

  // `reads` names the tab whose session this panel shows: its own, except for bo.
  function open(name, actor, device, reads) {
    const tab = world.tab(name, { actor, device });
    const of = reads ?? tab;
    const host = Object.assign(document.createElement('section'), { className: 'tab' });
    host.dataset.tab = name;
    host.innerHTML = `<h4>${name} · ${device}</h4>
      <p>${reads ? `${reads.name}'s session` : 'my session'}: <strong class="status">connecting</strong></p>
      <p class="muted">link <span class="link"></span>, connections opened: <span class="conns"></span></p>
      <button>Log out</button><p class="muted">answer: <output class="answer">not tried</output></p>`;
    stage.querySelector('.tabs').append(host);
    const session = () => tab.store.doc('session', of.link.session_key);
    host.querySelector('button').onclick = () => session().logout()
      .then(() => 'done', (refusal) => `${refusal.class}: ${refusal.why}`)
      .then((answer) => { host.querySelector('.answer').textContent = answer; });
    const view = track(host, () => {
      // A closed connection would show here: the link reconnects, and that opens a second one.
      host.querySelector('.link').textContent = tab.store.net.link;
      host.querySelector('.conns').textContent = tab.conns.length;
      if (tab.store.net.link !== 'up' || of.store.net.link !== 'up') return;
      const { data } = session();
      if (data) host.querySelector('.status').textContent = data.logged_out ? 'logged out' : 'logged in';
    });
    return { ...tab, view };
  }
  const ann = open('ann 1', 'user:ann', 'laptop');
  const all = [ann, open('ann 2', 'user:ann', 'laptop'), open('ann phone', 'user:ann', 'phone'),
    // A hub answers every sub, so bo can read the laptop's session doc once he has its key.
    open('bo', 'user:bo', 'desk', ann)];

  return () => { for (const tab of all) tab.view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until, sleep, lines }) {
  const status = () => texts('.status').join();
  const links = () => texts('.link').map((link, i) => `${link} ${texts('.conns')[i]}`).join();
  await until(() => status() === 'logged in,logged in,logged in,logged in', 'four tabs logged in');
  click('[data-tab="bo"] button');
  await until(() => text('[data-tab="bo"] .answer') !== 'not tried', 'the answer to bo');
  await sleep(100);
  const refused = { answer: text('[data-tab="bo"] .answer'), status: status(), logged: lines().length };
  click('[data-tab="ann 2"] button');
  await until(() => status() === 'logged out,logged out,logged in,logged out', 'the logout in every tab that reads the laptop session');
  await sleep(100);
  const saw = { refused, status: status(), links: links(), answer: text('[data-tab="ann 2"] .answer'), logged: lines() };
  const ok = refused.answer === 'denied: not your session' && refused.status === 'logged in,logged in,logged in,logged in' && refused.logged === 0
    && saw.status === 'logged out,logged out,logged in,logged out' && saw.answer === 'done' && saw.links === 'up 1,up 1,up 1,up 1' && saw.logged.join('|') === 'on_logout: user:ann on laptop';
  return { ok, ...saw };
}
