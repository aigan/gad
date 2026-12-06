// A stopping hub and the job it still owes. `tick` is slow on purpose: it runs at the source until
// a button lets it finish. The hub is stopped while it runs, with a long deadline and with a short one.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="tick">ann ticks Milk</button><button id="finish">The source finishes</button></div>
    <div class="row"><button id="stop">Stop the hub, deadline 60 s</button><button id="deadline">Stop the hub, deadline 0.3 s</button></div>
    <p class="value" id="item"></p>
    <p class="muted">stopping hub: <output id="old">none</output></p>
    <p class="muted">its report: <output id="report">none yet</output></p>
    <p class="muted">runs at the source: <output id="runs">0</output> · answers ann got: <output id="answers">0</output></p>`;
  const $ = (selector) => stage.querySelector(selector);

  let runs = 0;
  let go = Promise.withResolvers();
  const world = make_world({ kinds: [Item], docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk', done: false } }],
    actions: { item: { async tick(_, tx) { $('#runs').textContent = ++runs; await go.promise; tx.set(this, { done: !this.data.done }); } } } });
  $('#finish').onclick = () => { go.resolve(); go = Promise.withResolvers(); };

  const ann = world.tab('ann');
  const item = () => ann.store.doc('item', 'i1');
  const view = track($('#item'), (p) => { const [data] = need(item().data); p.textContent = `${data.done ? '☑' : '☐'} ${data.name}`; });
  let answers = 0;
  $('#tick').onclick = () => item().action('tick', {}, { queue: true }).then(() => { $('#answers').textContent = ++answers; });

  // world.upgrade() puts a new hub in place and calls stop({timeout}) on the old one. stop()
  // resolves once the old hub has no connection left, to {forced}: per connection the deadline
  // closed, the ids it still had open. hub.stop() with no timeout waits without a limit.
  let old = null;
  const stop = async (timeout) => {
    old = world.hub();
    $('#report').textContent = 'none yet';
    const { forced } = await world.upgrade({ timeout });
    $('#report').textContent = forced.length ? forced.map((conn) => `closed ${conn.actor} with ${conn.jobs.length} job open`).join(', ') : 'nothing abandoned';
  };
  $('#stop').onclick = () => stop(60_000);
  $('#deadline').onclick = () => stop(300);

  // Plain counts of the hub being stopped, read by a timer: its connections and their open jobs.
  const show = () => {
    if (!old) return;
    const conns = [...old.conns];
    $('#old').textContent = `${old.ver_base}, ${conns.length} connection, ${conns.reduce((n, conn) => n + conn.jobs.size, 0)} job open`;
  };
  const timer = setInterval(show, 30);
  return () => { clearInterval(timer); go.resolve(); view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep }) {
  const see = () => ({ item: text('#item'), old: text('#old'), report: text('#report'), runs: text('#runs'), answers: text('#answers') });
  const steps = [];
  const step = async (label, want, hold = 0) => {
    const is = () => Object.entries(want).every(([k, v]) => see()[k] === v);
    await until(is, label).catch(() => {});
    if (hold) await sleep(hold);                     // it must also stay so
    steps.push({ label, ok: is(), saw: see() });
  };
  await step('the item drawn', { item: '☐ Milk', runs: '0' });
  click('#tick');
  await step('the action runs', { runs: '1' });
  click('#stop');
  await step('the hub waits for the job', { item: '☐ Milk', old: 'H1, 1 connection, 1 job open', report: 'none yet', answers: '0' }, 500);
  click('#finish');
  await step('answered, then closed', { item: '☑ Milk', old: 'H1, 0 connection, 0 job open', report: 'nothing abandoned', runs: '1', answers: '1' });

  click('#tick');
  await step('a second action runs', { runs: '2' });
  click('#deadline');
  await step('the deadline closes the connection', { item: '☑ Milk', old: 'H2, 0 connection, 0 job open', report: 'closed user:ann with 1 job open', runs: '2', answers: '1' }, 200);
  click('#finish');
  await step('the tab sent it again and it ran once', { item: '☐ Milk', runs: '2', answers: '2' }, 200);
  return { ok: steps.every((s) => s.ok), steps };
}
