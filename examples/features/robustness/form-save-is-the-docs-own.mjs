// A form has no save path of its own. Typing stages a working copy on the doc; save() sends
// that copy as the params of the doc's `set` action, with the version it was based on. The
// source commits it as one transaction, which is what both tabs then draw.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `<div class="tabs">
    <section class="tab" id="ann"><h4>ann</h4><p class="value name"></p>
      <p class="muted">staged: <output class="staged"></output></p>
      <div class="row"><input id="field" aria-label="Name" size="14"><button id="save">Save</button><button id="drop">Drop the edit</button></div></section>
    <section class="tab" id="bo"><h4>bo</h4><p class="value name"></p></section></div>`;
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Sow carrots', done: false } }] });
  const ann = world.tab('ann', { start: false });
  // Log the action ann's tab sends, and each transaction it receives after that.
  const open = ann.link.transport;
  let sent = false;
  ann.link.transport = (io) => {
    const conn = open({ ...io, on_message(msg) {
      if (sent && msg.type === 'tx') log(`ann receives tx ${msg.owner} ${msg.ver_g}: ${msg.changes.map((c) => `${c.kind}/${c.key}`).join(', ')}`);
      io.on_message(msg);
    } });
    return { ...conn, send(msg) {
      if (msg.type === 'method') { sent = true; log(`ann sends method ${msg.name} ${msg.kind}/${msg.key}, version ${msg.version.ver_base} ${msg.version.ver_g}, params ${JSON.stringify(msg.params)}`); }
      conn.send(msg);
    } };
  };
  ann.link.start();
  const bo = world.tab('bo');

  const views = [ann, bo].map((tab) => {
    const host = stage.querySelector(`#${tab.name}`);
    return track(host, () => {
      const todo = tab.store.doc('todo', 't1');
      const [data] = need(todo.data);
      host.querySelector('.name').textContent = data.name;         // data is never the staged copy
      const staged = host.querySelector('.staged');
      if (staged) staged.textContent = todo.doc_new ? `"${todo.doc_new.name}" (not saved)` : 'nothing';
    });
  });
  const todo = () => ann.store.doc('todo', 't1');
  stage.querySelector('#field').oninput = (event) => todo().stage({ name: event.target.value });
  stage.querySelector('#save').onclick = () => todo().save().catch((error) => log(`not saved: ${error.why ?? error.message}`));
  stage.querySelector('#drop').onclick = () => todo().unstage();
  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, until, lines }) {
  const now = () => `ann ${text('#ann .name')}, staged ${text('#ann .staged')}; bo ${text('#bo .name')}`;
  await until(() => text('#ann .name') === 'Sow carrots' && text('#bo .name') === 'Sow carrots', 'both tabs');
  type('#field', 'Sow beans');
  await until(() => text('#ann .staged') !== 'nothing', 'the staged copy drawn');
  const saw = { staged: now(), log_before: lines().length };
  click('#save');
  await until(() => text('#bo .name') === 'Sow beans' && text('#ann .staged') === 'nothing', 'the save in both tabs');
  saw.saved = now();
  saw.log = lines();
  const ok = saw.staged === 'ann Sow carrots, staged "Sow beans" (not saved); bo Sow carrots' && saw.log_before === 0
    && saw.saved === 'ann Sow beans, staged nothing; bo Sow beans'
    && saw.log.join(' | ') === 'ann sends method set todo/t1, version A 1, params {"name":"Sow beans","done":false} | ann receives tx demo 2: todo/t1';
  return { ok, ...saw };
}
