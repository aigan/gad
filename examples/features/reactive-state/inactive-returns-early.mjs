// A panel nobody sees does nothing: its draw first asks whether it is active, and returns when
// it is not. That run read only the condition, so only the condition runs it again. Its docs
// stay subscribed for a while, so coming back shows current values and sends nothing.
import { Doc } from '../../../gad/doc.mjs';
import { world } from '../../../gad/engine.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Quote extends Doc { static kind = 'panel_quote'; }
const KEYS = ['ink', 'oil', 'tin'];

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="quotes">not drawn yet</p>
    <p class="muted">the panel is <output id="shown"></output> · draws: <output id="draws">0</output> · subscribed: <output id="subs"></output></p>
    <div class="row"><button id="toggle">Hide or show the panel</button><button id="change">The source changes all three</button></div>`;
  const $ = (id) => stage.querySelector(`#${id}`);
  const page = make_world({ kinds: [Quote], docs: KEYS.map((key) => ({ kind: 'panel_quote', key, data: { price: 1 } })) });
  const { store } = page.tab('ann');
  const tabs = world.observable({ current: 'quotes' });
  const panel = { get active() { return tabs.current === 'quotes'; } };

  let draws = 0;
  const view = track($('quotes'), (host) => {
    $('draws').textContent = ++draws;
    if (!panel.active) return;
    host.textContent = KEYS.map((key) => `${key} ${store.doc('panel_quote', key).data?.price ?? '…'}`).join(', ');
  });
  const status = track($('shown'), (host) => {
    host.textContent = panel.active ? 'shown' : 'hidden';
    $('subs').textContent = KEYS.filter((key) => store.peek('panel_quote', key).subscribed).length;
  });

  let price = 1;
  $('toggle').onclick = () => { tabs.current = panel.active ? 'other' : 'quotes'; };
  $('change').onclick = () => {
    price += 1;
    page.source.commit(KEYS.map((key) => ({ kind: 'panel_quote', key, data: { price } })));
  };
  return () => { view.disconnect(); status.disconnect(); page.stop(); };
}

export async function check(stage, { click, text, until, sleep }) {
  const saw = () => ({ quotes: text('#quotes'), draws: Number(text('#draws')), subs: text('#subs') });
  await until(() => text('#quotes') === 'ink 1, oil 1, tin 1' && text('#subs') === '3', 'the first quotes');
  click('#toggle');
  await until(() => text('#shown') === 'hidden', 'the panel hidden');
  const hidden = saw();
  click('#change');
  click('#change');
  await sleep(100); // long enough for a draw, had the changes caused one
  const changed = saw();
  click('#toggle');
  await until(() => text('#shown') === 'shown', 'the panel shown');
  const back = saw();
  const ok = changed.quotes === 'ink 1, oil 1, tin 1' && changed.draws === hidden.draws && changed.subs === '3'
    && back.quotes === 'ink 3, oil 3, tin 3' && back.draws === hidden.draws + 1;
  return { ok, hidden, changed, back };
}
