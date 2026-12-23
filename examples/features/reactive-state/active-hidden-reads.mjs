// Pausing draws and holding reads while inactive. One active() handle gates both track and
// request: while inactive, draws pause and reads are owed instead of made, and show() wakes
// the draw and makes each owed read once.
import { Doc, Store } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { request, active } from '../../../gad/request.mjs';

class Quote extends Doc { static kind = 'panel_quote'; }

// The loader stands in for a fetch. It counts its calls, and the count is the answer.
let loads = 0;
const quotes = request(Quote, async () => ({ load: ++loads }));

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="quote">no answer yet</p>
    <p class="muted">the panel is <output id="shown"></output> · reads owed: <output id="owed"></output></p>
    <div class="row"><button id="hide-panel">Hide the panel</button><button id="refresh">Refresh</button>
      <button id="show-panel">Show the panel</button></div>`;
  loads = 0;
  const store = new Store().register(Quote);
  const quote = store.doc('panel_quote', 'today');
  const panel = active(true);   // shown from the start

  // The same handle pauses both the draw and the request reads.
  const host = stage.querySelector('#quote');
  const view = track(host, () => {
    quotes.read(quote, { active: panel });   // a join: asked on every draw, loaded once
    if (quote.data) host.textContent = `answer from load ${quote.data.load}`;
  }, { active: panel });

  const status = () => {
    stage.querySelector('#shown').textContent = panel.shown ? 'shown' : 'hidden';
    stage.querySelector('#owed').textContent = panel.owed;
  };
  stage.querySelector('#hide-panel').onclick = () => { panel.hide(); status(); };
  stage.querySelector('#refresh').onclick = () => { quotes.read(quote, { mode: 'again', active: panel }); status(); };
  stage.querySelector('#show-panel').onclick = () => { panel.show(); status(); };
  status();

  return () => { quotes.cancel(quote); view.disconnect(); };
}

export async function check(stage, { click, text, until, sleep }) {
  await until(() => text('#quote') === 'answer from load 1', 'the first answer');
  click('#hide-panel');
  for (let i = 0; i < 5; i++) click('#refresh');
  await sleep(100);   // nothing is expected to happen: a load, if one ran, would have landed by now
  const hidden = { quote: text('#quote'), owed: text('#owed') };
  click('#show-panel');
  await until(() => text('#quote') === 'answer from load 2', 'the owed read');
  await sleep(100);   // and no second one follows
  const shown = { quote: text('#quote'), owed: text('#owed') };
  const ok = hidden.quote === 'answer from load 1' && hidden.owed === '1' && shown.quote === 'answer from load 2' && shown.owed === '0';
  return { ok, hidden, shown };
}
