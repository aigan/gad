// A connection that swallows messages is found out by the missing ack. The hub acknowledges
// each action when it receives it. With the black hole on, nothing ann's tab sends arrives:
// after ack_min_ms (300 ms here, 1000 by default) the link closes the connection, opens a new
// one and sends the action again, waiting twice as long there. The source runs it once, however
// often it was sent.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <label class="row"><input type="checkbox" id="hole"> Black hole: nothing ann's tab sends arrives</label>
    <section class="tab" id="ann"><h4>ann</h4><p class="value" id="line"></p><button id="tick">Tick the todo</button></section>
    <p class="muted">connections opened: <output id="conns">0</output> · times the action was sent: <output id="sent">0</output>
      · times the source ran it: <output id="runs">0</output></p>`;
  const count = (id) => { const out = stage.querySelector(id); out.textContent = Number(out.textContent) + 1; };
  const world = make_world({
    kinds: [Todo],
    docs: [{ kind: 'todo', key: 't1', data: { name: 'Sow carrots', done: false } }],
    actions: { todo: { tick(params, tx) { count('#runs'); tx.set(this, { done: true }); } } },
  });
  const ann = world.tab('ann', { start: false, ack_min_ms: 300 });
  // The transport, with a hole in the way to the hub. What the hub sends still arrives.
  const open = ann.link.transport;
  ann.link.transport = (io) => {
    const conn = open(io);
    count('#conns');
    return { send(msg) {
      if (msg.type === 'method') { count('#sent'); log(`ann sends ${msg.name}, req ${msg.req}, on connection ${stage.querySelector('#conns').textContent}`); }
      if (!stage.querySelector('#hole').checked) conn.send(msg);
    }, close(...how) { log(`ann closes connection ${stage.querySelector('#conns').textContent}`); conn.close(...how); } };
  };
  ann.link.start();

  const host = stage.querySelector('#ann');
  const view = track(host, () => {
    const todo = ann.store.doc('todo', 't1');
    const [data] = need(todo.data);
    stage.querySelector('#line').textContent = `${data.done ? '☑' : '☐'} ${data.name}`;
  });
  stage.querySelector('#tick').onclick = () => ann.store.doc('todo', 't1').action('tick').catch((error) => log(`refused: ${error.why ?? error.message}`));
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, lines }) {
  await until(() => text('#line') === '☐ Sow carrots', 'the todo drawn');
  click('#hole');
  const t0 = performance.now();
  click('#tick');
  await until(() => Number(text('#sent')) >= 2, 'the action sent again on a new connection');
  const saw = { ms: Math.round(performance.now() - t0), held: `${text('#line')}, runs ${text('#runs')}`, log: lines().slice(0, 3) };
  click('#hole');
  await until(() => text('#line') === '☑ Sow carrots', 'the tick, once the hole is closed', 8000);
  saw.landed = `${text('#line')}, runs ${text('#runs')}`;
  saw.reqs = [...new Set(lines().filter((l) => l.startsWith('ann sends')).map((l) => l.split(',')[1]))];
  const ok = saw.ms >= 280 && saw.held === '☐ Sow carrots, runs 0' && saw.landed === '☑ Sow carrots, runs 1' && saw.reqs.length === 1
    && saw.log.join(' | ') === 'ann sends tick, req ann.1, on connection 1 | ann closes connection 1 | ann sends tick, req ann.1, on connection 2';
  return { ok, ...saw, sent: text('#sent'), conns: text('#conns') };
}
