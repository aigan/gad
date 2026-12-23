// disconnect() ends everything the host held: its recording is disposed and, a task later, the
// doc only it read is released, so the tab sends `unsub`. connect() draws afresh and the tab
// sends `sub` again. The log shows what ann's tab sends about the todo.
import { Doc } from '../../../gad/doc.mjs';
import { track, settled } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div id="place"><p class="value" id="line"></p></div>
    <p class="muted">docs this store has a reader for: <output id="observed"></output> · draws: <output id="draws"></output></p>
    <div class="row"><button id="remove">Remove the line</button><button id="rename">The source renames the todo</button>
      <button id="add">Add it back</button></div>`;
  // `max_idle: 0` releases immediately on disconnect so the log shows `unsub` and reconnect `sub`.
  const world = make_world({ kinds: [Todo], store: { max_idle: 0 }, docs: [{ kind: 'todo', key: 't1', data: { name: 'Sow carrots' } }] });
  const ann = world.tab('ann', { start: false });
  // Log each sub and unsub on its way out; nothing is changed or held back.
  const open = ann.link.transport;
  ann.link.transport = (io) => {
    const conn = open(io);
    return { ...conn, send(msg) { if (msg.type.endsWith('sub')) log(`ann sends ${msg.type} ${msg.kind}/${msg.key}`); conn.send(msg); } };
  };
  ann.link.start();

  const line = stage.querySelector('#line');
  const view = track(line, () => { line.textContent = ann.store.doc('todo', 't1').data?.name ?? '…'; });
  // The release runs a task after the disconnect; settled() resolves once it has.
  const show = async () => {
    await settled();
    stage.querySelector('#observed').textContent = ann.store.stats().observed;
    stage.querySelector('#draws').textContent = view.draws;
  };
  show();
  stage.querySelector('#remove').onclick = () => { line.remove(); view.disconnect(); show(); };
  stage.querySelector('#add').onclick = () => { stage.querySelector('#place').append(line); view.connect(); show(); };
  stage.querySelector('#rename').onclick = () => world.source.commit([{ kind: 'todo', key: 't1', patch: { name: 'Sow beans' } }]);
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, lines }) {
  await until(() => text('#line') === 'Sow carrots' && text('#observed') === '1', 'the todo drawn');
  click('#remove');
  await until(() => lines().length === 2 && text('#observed') === '0', 'the unsub');
  const removed = { log: lines().join(' | '), observed: text('#observed') };
  click('#rename');
  click('#add');
  await until(() => text('#line') === 'Sow beans' && text('#observed') === '1', 'the renamed todo drawn');
  const log = lines().join(' | ');
  const ok = removed.log === 'ann sends sub todo/t1 | ann sends unsub todo/t1' && log === `${removed.log} | ann sends sub todo/t1`;
  return { ok, removed, log, draws: text('#draws') };
}
