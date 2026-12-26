// A Source and a Hub in the page. The source owns three todos, the hub serves them, and two
// tabs each have a store and a link. The log shows the messages on ann's connection.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { Hub, Source } from '../../../gad/hub.mjs';
import { Link } from '../../../gad/link.mjs';
import { track } from '../../../gad/track.mjs';
import { in_memory } from '../../lib/in-memory.mjs';

class Todo extends Doc { static kind = 'todo'; }
const NAMES = { t1: 'Buy milk', t2: 'Call mom', t3: 'Fix the bug' };

export default function demo(stage, { log }) {
  stage.innerHTML = `<div class="tabs">
    <section class="tab"><h4>ann</h4><ul id="ann"></ul></section>
    <section class="tab"><h4>bo</h4><ul id="bo"></ul></section></div>`;

  // The server side: who owns the docs, and who answers the tabs. `set` is every kind's own action.
  const source = new Source({ owner: 'demo', ver_base: 'A', ver_g: 1, authorize: { todo: () => true },
    docs: Object.entries(NAMES).map(([key, name]) => ({ kind: 'todo', key, data: { name, done: false } })) });
  const hub = new Hub({ ver_base: 'H1', sources: [source], auto: true });

  // A tab: a store, and a link whose transport is a function call instead of a socket.
  const undo = [];
  const tab = (name, said) => {
    const store = new Store().register(Todo);
    const { transport } = in_memory(() => hub, { actor: `user:${name}` });
    const link = new Link({ store, transport: said ? said(transport) : transport, tab: name }).start();
    const host = stage.querySelector(`#${name}`);
    const view = track(host, () => {
      host.replaceChildren(...Object.keys(NAMES).map((key) => {
        const doc = store.doc('todo', key);
        const li = document.createElement('li');
        const box = Object.assign(document.createElement('input'), { type: 'checkbox', id: `${name}-${key}`, checked: !!doc.data?.done });
        box.onchange = () => doc.action('set', { done: box.checked }, { queue: true });
        const label = document.createElement('label');
        label.append(box, ` ${doc.data?.name ?? '…'}`);
        li.append(label);
        return li;
      }));
    });
    undo.push(() => { view.disconnect(); link.stop(); });
  };

  // ann's transport, with each message written to the log as it crosses (until Reset ends this run).
  let running = true;
  const what = (msg) => [msg.type, msg.name, msg.key ?? msg.changes?.map((ch) => ch.key).join(' ')].filter(Boolean).join(' ');
  tab('ann', (transport) => (handlers) => {
    const t = transport({ ...handlers, on_message(msg) { if (running) log(`hub → ann: ${what(msg)}`); handlers.on_message(msg); } });
    return { ...t, send(msg) { log(`ann → hub: ${what(msg)}`); t.send(msg); } };
  });
  tab('bo');
  return () => { running = false; undo.forEach((fn) => fn()); };
}

export async function check(stage, { click, texts, until, lines }) {
  await until(() => texts('#bo li').join() === 'Buy milk,Call mom,Fix the bug', "bo's three rows");
  const first = lines().slice(0, 4);
  click('#ann-t1');
  await until(() => stage.querySelector('#bo-t1').checked, "bo's t1 ticked");
  await until(() => lines().includes('hub → ann: result'), "the action's result");
  const said = lines().slice(lines().indexOf('ann → hub: method set t1'));
  const began = ['hub → ann: welcome', 'ann → hub: sub t1', 'ann → hub: sub t2', 'ann → hub: sub t3'];
  const want = ['ann → hub: method set t1', 'hub → ann: ack', 'hub → ann: tx t1', 'hub → ann: result'];
  const others = ['#bo-t2', '#bo-t3'].filter((id) => stage.querySelector(id).checked);
  return { ok: first.join() === began.join() && said.join() === want.join() && others.length === 0, first, said, others };
}
