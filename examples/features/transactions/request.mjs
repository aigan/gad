// Requests for values that must wait. A request feeds the docs of one kind from an async load:
// the answer is written into the doc, a failure into doc.error. `join` shares the pending read
// and reads nothing once the doc has answered; `again` reads once more.
import { Doc, Store } from '../../../gad/doc.mjs';
import { request } from '../../../gad/request.mjs';
import { track } from '../../../gad/track.mjs';

class Quote extends Doc { static kind = 'tx_quote'; }   // a kind is fed by a request or by a link, never both

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <p class="quote value"></p>
    <p class="muted">loads started: <output class="loads">0</output> · error: <output class="error">–</output></p>
    <div class="row"><button class="join">Ask 20 times (join)</button><button class="again">Ask again</button>
      <label><input type="checkbox" class="fail"> Loads fail</label></div>`;
  let loads = 0;
  let live = true;   // false once this run is undone: a wait that ends then writes no line
  const quotes = request(Quote, async () => {
    const n = ++loads;
    stage.querySelector('.loads').textContent = n;
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (stage.querySelector('.fail').checked) throw { class: 'transient', why: 'the server is busy' };
    return { text: `the answer of load ${n}` };
  }, { retries: 1, wait: () => 100 });   // a transient failure is tried once more, after 0.1 s

  const store = new Store().register(Quote);   // no hub: a request needs none
  const quote = store.doc('tx_quote', 'q1');
  const view = track(stage.querySelector('.quote'), (host) => {
    host.textContent = quote.data?.text ?? 'not read';
    stage.querySelector('.error').textContent = quote.error ? `${quote.error.class}: ${quote.error.why}` : '–';
  });

  stage.querySelector('.join').onclick = async () => {
    await Promise.all(Array.from({ length: 20 }, () => quotes.read(quote)));   // read() never rejects
    if (live) log(`20 callers answered; loads started: ${loads}`);
  };
  stage.querySelector('.again').onclick = async () => {
    quotes.read(quote, { mode: 'again' });
    await quotes.landed(quote);   // settles when the pending read and its follow-ups are in
    if (live) log(`landed: ${quote.error ? 'with an error' : quote.data.text}`);
  };

  return () => { live = false; quotes.cancel(quote); view.disconnect(); };
}

export async function check(stage, { click, text, until, sleep, lines }) {
  const see = () => `${text('.quote')} / loads ${text('.loads')} / ${text('.error')}`;
  const shows = (want) => until(() => see() === want, want);
  await shows('not read / loads 0 / –');
  click('.join');
  await shows('the answer of load 1 / loads 1 / –');
  click('.join');   // the doc has answered: a join reads nothing
  await until(() => lines().length === 2, 'the second twenty answered');
  await sleep(50);
  const joined = see();
  click('.again');
  await shows('the answer of load 2 / loads 2 / –');
  click('.fail'); click('.again');
  await shows('the answer of load 2 / loads 4 / transient: the server is busy');   // one try, one retry, data kept
  click('.fail'); click('.again');
  await shows('the answer of load 5 / loads 5 / –');
  await until(() => lines().length === 5, 'every landed line');
  const ok = joined === 'the answer of load 1 / loads 1 / –'
    && lines().join(' | ') === '20 callers answered; loads started: 1 | 20 callers answered; loads started: 1 | landed: the answer of load 2 | landed: with an error | landed: the answer of load 5';
  return { ok, joined, lines: lines() };
}
