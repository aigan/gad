// A tab doc per connection. Every tab of the device lists the session's members: one tab doc
// for each open connection, with its data. Closing a connection takes its doc away, and a tab
// doc takes no action, not even from its own tab.
import { track, need } from '../../../gad/track.mjs';
import { Session, Tab } from '../../../gad/session.mjs';
import { SessionSource } from '../../../gad/hub-session.mjs';
import { make_world } from '../../lib/world.mjs';

export default function demo(stage) {
  stage.innerHTML = '<div class="row"><button id="open-tab">Open a tab on the laptop</button></div><div class="tabs"></div>';
  let keys = 0;
  let clock = 0;
  const sessions = new SessionSource({ ver_base: 'S', new_key: () => `k${++keys}`, now: () => ++clock });
  const world = make_world({ kinds: [Session, Tab], sources: [sessions] });

  const undo = new Set();
  function open() {
    const tab = world.tab(`tab ${world.tabs.length + 1}`, { actor: 'user:ann', device: 'laptop' });
    const host = Object.assign(document.createElement('section'), { className: 'tab' });
    host.dataset.tab = tab.name;
    host.innerHTML = `<h4>${tab.name}</h4><ul></ul>
      <p class="row"><button class="close">Close this tab</button><button class="write">Write to my tab doc</button></p>
      <p class="muted">write: <output class="answer">not tried</output></p>`;
    stage.querySelector('.tabs').append(host);
    const view = track(host, () => {
      if (tab.store.net.link !== 'up') return;
      const shown = tab.store.doc('session', tab.link.session_key).combined();
      if (!shown) return;
      host.querySelector('ul').replaceChildren(...shown.rows.map((row) => {
        // Each member is a tab doc: {session, actor, connected}. link.tab_key says which is this tab's.
        const [data] = need(row.doc.data);
        const mine = row.doc.key === tab.link.tab_key ? ', this tab' : '';
        return Object.assign(document.createElement('li'), { textContent: `tab ${row.doc.key}: connected ${data.connected}, session ${data.session}${mine}` });
      }));
    });
    const close = () => { view.disconnect(); tab.link.stop(); host.remove(); undo.delete(close); };
    undo.add(close);
    // Closing a tab closes its connection; the hub then removes its tab doc.
    host.querySelector('.close').onclick = close;
    // `set` is the action every kind has. The SessionSource refuses it, and every other, on a tab doc.
    host.querySelector('.write').onclick = () => tab.store.doc('tab', tab.link.tab_key).action('set', { note: 'hello' })
      .then(() => 'allowed', (refusal) => `${refusal.class}: ${refusal.why}`)
      .then((answer) => { host.querySelector('.answer').textContent = answer; });
  }
  stage.querySelector('#open-tab').onclick = open;
  open();
  open();

  return () => { for (const close of [...undo]) close(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const rows = (name) => texts(`[data-tab="${name}"] li`).join(' | ');
  const TWO = (mine) => ['k1', 'k3'].map((key, i) => `tab ${key}: connected ${i + 2}, session k2${key === mine ? ', this tab' : ''}`).join(' | ');
  await until(() => rows('tab 1') === TWO('k1') && rows('tab 2') === TWO('k3'), 'two tab docs in both tabs');
  const two = { 'tab 1': rows('tab 1'), 'tab 2': rows('tab 2') };
  click('#open-tab');
  await until(() => texts('li').length === 9, 'three tabs listing three tab docs');
  click('[data-tab="tab 1"] .write');
  await until(() => text('[data-tab="tab 1"] .answer') !== 'not tried', 'the answer');
  const answer = text('[data-tab="tab 1"] .answer');
  click('[data-tab="tab 2"] .close');
  await until(() => texts('li').length === 4, 'two tabs listing two tab docs');
  const after = { 'tab 1': rows('tab 1'), 'tab 3': rows('tab 3') };
  const ok = answer === 'denied: a tab takes no set' && after['tab 1'] === 'tab k1: connected 2, session k2, this tab | tab k4: connected 4, session k2'
    && after['tab 3'] === 'tab k1: connected 2, session k2 | tab k4: connected 4, session k2, this tab';
  return { ok, two, answer, after };
}
