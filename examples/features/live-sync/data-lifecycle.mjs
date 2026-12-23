// Release of unused data. A doc is subscribed while a draw reads it. When the last draw that read
// it goes, the store gives the subscription up after the draw flush and keeps the data, marked
// cached. A draw that comes back paints from it at once and resumes it by version.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { tap, line } from './wire.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div class="row"><button id="toggle">Open the detail of Bread</button></div>
    <p>List: <span id="list"></span></p>
    <p>Detail: <span id="detail" class="muted">closed</span></p>
    <p class="muted">the hub subscribes for this tab: <output id="subs"></output><br>
      the store holds <output id="docs"></output> docs, <output id="observed"></output> read by a draw<br>
      Bread in the store: <output id="bread"></output></p>`;
  // `max_idle: 0` disables the default idle subscription cache so closing the detail shows
  // immediate `unsub` and versioned resume.
  const world = make_world({ kinds: [Item], store: { max_idle: 0 }, docs: [
    { kind: 'item', key: 'i1', data: { name: 'Milk' } },
    { kind: 'item', key: 'i2', data: { name: 'Bread', note: 'Rye, sliced' } },
  ] });
  const ann = tap(world.tab('ann', { start: false }), (dir, msg) => log(line(dir, msg)));

  const list = stage.querySelector('#list');
  const list_view = track(list, () => { list.textContent = need(ann.store.doc('item', 'i1').data)[0].name; });

  // The detail is a second draw, of another doc. Opening it starts the draw; closing it stops the
  // draw. Neither says anything about subscriptions.
  const detail = stage.querySelector('#detail');
  let detail_view = null;
  stage.querySelector('#toggle').onclick = (event) => {
    if (detail_view) { detail_view.disconnect(); detail_view = null; detail.textContent = 'closed'; }
    else detail_view = track(detail, () => { const [data] = need(ann.store.doc('item', 'i2').data); detail.textContent = `${data.name}: ${data.note}`; });
    event.target.textContent = detail_view ? 'Close the detail of Bread' : 'Open the detail of Bread';
  };

  // The hub's record of this connection and the store's own counts are plain values, so a timer shows them.
  const show = () => {
    const stats = ann.store.stats();
    const bread = ann.store.docs.get('item#i2');
    stage.querySelector('#subs').textContent = [...ann.conns.at(-1).subs].sort().join(', ') || 'nothing';
    stage.querySelector('#docs').textContent = stats.docs;
    stage.querySelector('#observed').textContent = stats.observed;
    stage.querySelector('#bread').textContent = !bread ? 'not held' : bread.live ? 'live' : bread.cached ? 'kept, cached, not live' : 'asked for';
  };
  const timer = setInterval(show, 50);

  return () => { clearInterval(timer); detail_view?.disconnect(); list_view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, lines }) {
  const seen = () => `${text('#detail')} · subs ${text('#subs')} · docs ${text('#docs')} read ${text('#observed')} · bread ${text('#bread')}`;
  const steps = [];
  const step = async (want) => { await until(() => seen() === want, want); steps.push(seen()); };
  await step('closed · subs item/i1 · docs 1 read 1 · bread not held');
  click('#toggle');
  await step('Bread: Rye, sliced · subs item/i1, item/i2 · docs 2 read 2 · bread live');
  click('#toggle');
  await step('closed · subs item/i1 · docs 2 read 1 · bread kept, cached, not live');
  const unsub = lines().includes('→ unsub item/i2');
  click('#toggle');
  await step('Bread: Rye, sliced · subs item/i1, item/i2 · docs 2 read 2 · bread live');
  const resumed = lines().includes('→ sub item/i2 at version A 1') && lines().includes('← ready unchanged');
  return { ok: unsub && resumed, unsub, resumed, steps, lines: lines() };
}
