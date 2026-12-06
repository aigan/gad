// A cheap resubscribe burst. Fifty docs are held when the connection is lost. On the next
// connection each is resumed with its held version, and each that did not change is answered
// `unchanged`: one small message, and no data.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { tap } from './wire.mjs';

class Item extends Doc { static kind = 'item'; }
const KEYS = Array.from({ length: 50 }, (_, i) => `i${i + 1}`);
const docs = KEYS.map((key) => ({ kind: 'item', key, data: { name: `Item ${key}`, note: 'A line of text that stands for the content of a real doc.' } }));

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="cut">Cut the connection</button></div>
    <p><output id="drawn">0</output> items drawn, each <output id="state"></output></p>
    <table><thead><tr><td></td><th>bytes received</th><th>docs sent whole</th><th>answered unchanged</th></tr></thead><tbody>
      <tr id="first"><th scope="row">first load</th><td class="bytes">0</td><td class="whole">0</td><td class="unchanged">0</td></tr>
      <tr id="resume"><th scope="row">after the reconnect</th><td class="bytes">0</td><td class="whole">0</td><td class="unchanged">0</td></tr>
    </tbody></table>`;
  const world = make_world({ kinds: [Item], docs });

  // Everything the tab receives is counted into the row of the phase it arrived in.
  let phase = 'first';
  const add = (what, n) => { const cell = stage.querySelector(`#${phase} .${what}`); cell.textContent = Number(cell.textContent) + n; };
  const ann = tap(world.tab('ann', { start: false }), (dir, msg) => {
    if (dir !== '←') return;
    add('bytes', JSON.stringify(msg).length);
    if (msg.type === 'tx') add('whole', msg.changes.filter((change) => 'data' in change).length);
    if (msg.unchanged) add('unchanged', 1);
  });

  // One draw holds all fifty: store.gather asks for every doc before the draw waits.
  const host = stage.querySelector('#drawn');
  const view = track(host, () => {
    const [items] = need(ann.store.gather('item', KEYS));
    host.textContent = items.length;
    stage.querySelector('#state').textContent = items.every((item) => item.state === 'normal') ? 'normal' : 'not all confirmed';
  });

  // A lost socket. The link reconnects at once and resumes what it holds.
  stage.querySelector('#cut').onclick = () => { phase = 'resume'; ann.drop(); };
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until, sleep }) {
  await until(() => text('#drawn') === '50' && text('#state') === 'normal', 'fifty items drawn');
  await sleep(100);
  const first = texts('#first td').map(Number);
  click('#cut');
  await until(() => text('#resume .unchanged') === '50' && text('#state') === 'normal', 'fifty resumes answered unchanged');
  await sleep(100);
  const resume = texts('#resume td').map(Number);
  const ok = first[1] === 50 && first[2] === 0 && resume[1] === 0 && resume[2] === 50 && resume[0] > 0 && resume[0] * 2 < first[0] && text('#drawn') === '50';
  return { ok, first, resume };
}
