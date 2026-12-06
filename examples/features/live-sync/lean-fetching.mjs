// Grouped reads. A draw that names every doc it needs before it waits sends all their subs
// together, so five docs cost one round trip. A draw that waits for each doc before it names the
// next pays one round trip per doc. The hub here is slow: 150 ms each way.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { tap, line } from './wire.mjs';

class Item extends Doc { static kind = 'item'; }
const NAMES = ['Milk', 'Bread', 'Eggs', 'Tea', 'Rice'];
// Two sets of the same five items, so that neither button finds the other's docs in the store.
const docs = ['a', 'b'].flatMap((set) => NAMES.map((name, i) => ({ kind: 'item', key: `${set}${i}`, data: { name } })));

export default function demo(stage, { log }) {
  const panel = (id, label) => `<section class="tab" id="${id}"><h4>${label}</h4>
    <p class="names muted">not read yet</p>
    <p class="muted">subs sent before the first answer: <output class="early">0</output><br>drawn after <output class="ms">–</output> ms</p></section>`;
  stage.innerHTML = `
    <div class="row"><button id="pass">Read five docs in one pass</button> <button id="chain">Read five docs one after another</button></div>
    <div class="tabs">${panel('a', 'one pass')}${panel('b', 'one after another')}</div>`;
  const world = make_world({ kinds: [Item], docs });
  world.slow(150);

  // Per set: how many subs went out before the first answer for that set came back.
  const answered = { a: false, b: false };
  const ann = tap(world.tab('ann', { start: false }), (dir, msg) => {
    log(line(dir, msg));
    if (msg.type === 'tx') for (const change of msg.changes) answered[change.key[0]] = true;
    if (msg.type !== 'sub' || answered[msg.key[0]]) return;
    const early = stage.querySelector(`#${msg.key[0]} .early`);
    early.textContent = Number(early.textContent) + 1;
  });
  const item = (key) => ann.store.doc('item', key).data;

  const views = [];
  const read = (set, draw) => {
    const t0 = performance.now();
    const host = stage.querySelector(`#${set} .names`);
    views.push(track(host, () => {
      host.textContent = draw().map((data) => data.name).join(', ');
      stage.querySelector(`#${set} .ms`).textContent = Math.round(performance.now() - t0);
    }));
  };
  // need() gets all five values at once: every doc is asked for before the draw waits.
  stage.querySelector('#pass').onclick = () => read('a', () => need(...NAMES.map((_, i) => item(`a${i}`))));
  // Here the draw waits at the first doc that has no data, and names the next only on a later draw.
  stage.querySelector('#chain').onclick = () => read('b', () => NAMES.map((_, i) => need(item(`b${i}`))[0]));

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const all = NAMES.join(', ');
  click('#pass');
  click('#chain');
  await until(() => text('#a .names') === all && text('#b .names') === all, 'both sets drawn', 8000);
  const saw = { pass_early: text('#a .early'), chain_early: text('#b .early'), pass_ms: Number(text('#a .ms')), chain_ms: Number(text('#b .ms')) };
  return { ok: saw.pass_early === '5' && saw.chain_early === '1' && saw.pass_ms * 2 < saw.chain_ms, ...saw };
}
