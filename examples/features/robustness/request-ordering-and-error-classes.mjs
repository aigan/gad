// A read that fails lands on its doc as an error with a class, and only `transient` is tried
// again. A read that was superseded writes nothing: the older load below answers last, and
// its answer is dropped.
import { Doc, Store } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { request } from '../../../gad/request.mjs';

class Quote extends Doc { static kind = 'robustness-quote'; }

let plans = [];                                       // what the next loads do, in order
let loads = 0;
const quotes = request(Quote, () => { loads++; return plans.shift()(); }, { retries: 1, wait: () => 50 });

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <p class="value" id="quote"></p>
    <p class="muted">doc.error: <output id="error"></output> · loads for this read: <output id="loads">0</output>
      · texts drawn: <output id="drawn"></output></p>
    <div class="row"><button id="not_found">Load fails: not_found</button><button id="denied">denied</button>
      <button id="transient">transient</button><button id="plain">a plain Error</button></div>
    <div class="row"><button id="race">Two reads; the older one answers last</button></div>`;
  const store = new Store().register(Quote);
  const host = stage.querySelector('#quote');
  const drawn = [];
  const view = track(host, () => {
    const quote = store.doc(Quote, 'q1');
    host.textContent = quote.data?.text ?? '(no data)';
    if (quote.data && drawn.at(-1) !== quote.data.text) drawn.push(quote.data.text);
    stage.querySelector('#drawn').textContent = drawn.join(', ') || 'none';
    stage.querySelector('#error').textContent = quote.error ? `${quote.error.class}: ${quote.error.why}` : 'none';
  });

  const read = async (...next) => {
    plans = next;
    loads = 0;
    await quotes.read(store.doc(Quote, 'q1'), { mode: 'latest' });   // settles when the read has landed; it never rejects
    stage.querySelector('#loads').textContent = loads;
  };
  const fails = (thrown) => () => { throw thrown; };
  for (const id of ['not_found', 'denied', 'transient']) {
    const plan = fails({ class: id, why: `the server said ${id}` });
    stage.querySelector(`#${id}`).onclick = () => read(plan, plan);  // a second plan, in case it is tried again
  }
  stage.querySelector('#plain').onclick = () => read(fails(new Error('the load has a bug')));
  const answers = (text, ms) => () => new Promise((resolve) => setTimeout(() => { log(`the load of "${text}" answered`); resolve({ text }); }, ms));
  stage.querySelector('#race').onclick = () => {
    read(answers('older answer', 400));
    setTimeout(() => read(answers('newer answer', 50)), 100);
  };
  return () => { quotes.cancel(store.doc(Quote, 'q1')); view.disconnect(); };
}

export async function check(stage, { click, text, until, sleep, lines }) {
  const saw = {};
  for (const id of ['not_found', 'denied', 'transient', 'plain']) {
    stage.querySelector('#loads').textContent = '';
    click(`#${id}`);
    await until(() => text('#loads') !== '', `the read after ${id}`);
    saw[id] = `${text('#error')} | loads ${text('#loads')}`;
  }
  click('#race');
  await until(() => lines().length === 2, 'both loads answered');
  await sleep(50);
  saw.race = `${text('#quote')} | drawn ${text('#drawn')} | ${text('#error')} | ${lines().join(', ')}`;
  const ok = saw.not_found === 'not_found: the server said not_found | loads 1' && saw.denied === 'denied: the server said denied | loads 1'
    && saw.transient === 'transient: the server said transient | loads 2' && saw.plain === 'internal: the load has a bug | loads 1'
    && saw.race === 'newer answer | drawn newer answer | none | the load of "newer answer" answered, the load of "older answer" answered';
  return { ok, ...saw };
}
