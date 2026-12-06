// Step 14, second demo: an action in flight when the connection goes, and when the hub is
// replaced. The action `tick` is slow on purpose: it runs at the source until a button lets it
// finish. The numbers under the item count what the link, the hub and the source each did.
import { Doc } from '../../gad/doc.mjs';
import { backoff } from '../../gad/link.mjs';
import { track, need } from '../../gad/track.mjs';
import { make_world } from '../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div class="row">
      <button id="tick">ann ticks Milk</button>
      <button id="finish">The source finishes</button>
      <button id="drop">ann loses the connection</button>
      <button id="upgrade">Upgrade the hub</button>
    </div>
    <p class="value" id="item"></p>
    <p class="muted">link: <output id="link"></output> · hub: <output id="hub"></output> ·
      ann's connections: <output id="conns"></output> · reconnects asked of wait: <output id="asked"></output></p>
    <p class="muted">runs at the source: <output id="runs"></output> · sent again: <output id="resent"></output> ·
      answers: <output id="answers"></output></p>`;

  // The source counts each run of `tick`, and holds it until the button resolves `go`.
  let runs = 0;
  let go = Promise.withResolvers();
  const world = make_world({ kinds: [Item], docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk', done: false } }],
    actions: { item: { async tick(_, tx) { runs++; await go.promise; tx.set(this, { done: !this.data.done }); } } } });
  stage.querySelector('#finish').onclick = () => { go.resolve(); go = Promise.withResolvers(); };

  // A `wait` that counts how often the link asks it for a reconnect, then answers as the default does.
  let asked = 0;
  const policy = backoff({ retry_ms: 50 });
  const ann = world.tab('ann', { wait: (ask) => { if (ask.what === 'reconnect') asked++; return policy(ask); } });

  const host = stage.querySelector('#item');
  const item = () => ann.store.doc('item', 'i1');
  const view = track(host, () => {
    const [data] = need(item().data);
    host.textContent = `${data.done ? '☑' : '☐'} ${data.name}`;
    stage.querySelector('#link').textContent = ann.store.net.link;
  });

  let answers = 0;
  stage.querySelector('#tick').onclick = () => item().action('tick', {}, { queue: true })
    .then(() => { answers++; }, (error) => log('refused:', error.why));
  stage.querySelector('#drop').onclick = () => ann.drop();
  // A new hub takes new connections. The old one says `offline`, answers what it has open and
  // closes; here it gives up on an open action after a minute.
  stage.querySelector('#upgrade').onclick = () => world.upgrade({ timeout: 60_000 });

  // These are plain counts, not docs, so a timer shows them.
  const show = () => {
    const put = (id, value) => { stage.querySelector(id).textContent = value; };
    put('#hub', world.hub().ver_base);
    put('#conns', ann.link.conns.length);
    put('#asked', asked);
    put('#runs', runs);
    put('#resent', ann.link.resent.length);   // requests a dead connection left open, each sent again
    put('#answers', answers);
  };
  show();
  const timer = setInterval(show, 30);

  return () => { clearInterval(timer); go.resolve(); view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep }) {
  const see = () => ({ item: text('#item'), busy: stage.querySelector('#item').dataset.gadState ?? '', link: text('#link'), hub: text('#hub'),
    conns: text('#conns'), asked: text('#asked'), runs: text('#runs'), resent: text('#resent'), answers: text('#answers') });
  const steps = [];
  const step = async (label, want, hold = 0) => {
    const is = () => Object.entries(want).every(([k, v]) => see()[k] === v);
    await until(is, label).catch(() => {});
    if (hold) await sleep(hold);   // the numbers must also stay there
    steps.push({ label, ok: is(), saw: see() });
  };
  // Every text the draw writes into #link, so a state shown between two steps is seen too.
  const links = [];
  const watch = new MutationObserver((records) => { for (const r of records) for (const n of r.addedNodes) links.push(n.textContent); });
  watch.observe(stage.querySelector('#link'), { childList: true });
  await step('ann draws Milk', { item: '☐ Milk', busy: '', link: 'up', hub: 'H1', conns: '1', asked: '0', runs: '0', resent: '0', answers: '0' });

  click('ann ticks Milk');
  await step('the action runs at the source', { item: '☐ Milk', busy: 'updating', runs: '1', answers: '0' });
  click('ann loses the connection');
  await step('the link reconnects and sends it again; it does not run again',
    { item: '☐ Milk', link: 'up', conns: '1', asked: '1', runs: '1', resent: '1', answers: '0' }, 200);
  click('The source finishes');
  await step('one run, one answer', { item: '☑ Milk', busy: '', runs: '1', resent: '1', answers: '1' }, 200);

  click('ann ticks Milk');
  await step('a second action runs', { runs: '2', answers: '1' });
  await sleep(0);   // the observer reports what was drawn so far
  const before_upgrade = links.length;
  click('Upgrade the hub');
  await step('two connections, the link up, wait not asked',
    { item: '☑ Milk', link: 'up', hub: 'H2', conns: '2', asked: '1', runs: '2', resent: '1', answers: '1' }, 200);
  click('The source finishes');
  await step('the old hub answers and closes', { item: '☐ Milk', busy: '', link: 'up', conns: '1', asked: '1', runs: '2', resent: '1', answers: '2' }, 200);

  click('ann ticks Milk');
  await step('the new hub takes the next action', { runs: '3' });
  click('The source finishes');
  await step('and answers it', { item: '☑ Milk', busy: '', hub: 'H2', conns: '1', asked: '1', runs: '3', resent: '1', answers: '3' });
  await sleep(0);
  watch.disconnect();
  const through_upgrade = links.slice(before_upgrade);
  const stayed_up = through_upgrade.length > 0 && through_upgrade.every((state) => state === 'up');
  const saw_the_loss = links.slice(0, before_upgrade).some((state) => state !== 'up');   // the lost connection did show
  return { ok: steps.every((s) => s.ok) && stayed_up && saw_the_loss, stayed_up, saw_the_loss, links: links.join(' '), steps };
}
