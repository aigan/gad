// One follow-up read however often it is asked. A notification says only "the price changed";
// the page answers each one by asking for a read in mode 'again'. A read takes a second here.
import { Doc, Store } from '../../../gad/doc.mjs';
import { request } from '../../../gad/request.mjs';
import { track } from '../../../gad/track.mjs';

class Price extends Doc { static kind = 'price'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="notify">The price changes and a notification arrives</button></div>
    <p class="value">price on the page: <output id="shown"></output></p>
    <p class="muted">price at the source of truth: <output id="truth">100</output> ·
      notifications: <output id="notes">0</output> · reads: <output id="reads">0</output> ·
      a read is out: <output id="out"></output></p>`;
  const $ = (selector) => stage.querySelector(selector);

  // The source of truth, played by a variable, and the one way to read it.
  let truth = 100;
  let reads = 0;
  const load = async () => {
    $('#reads').textContent = ++reads;
    const answer = { amount: truth };              // what the source said when the read began
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return answer;
  };
  const store = new Store().register(Price);
  const reader = request(Price, load, { mode: 'again' });
  const price = () => store.doc('price', 'milk');

  // The draw only reads the doc: its data, and `reading`, which is true while a read of it is out.
  // The page asks for the first read itself.
  const view = track($('#shown'), (out) => {
    out.textContent = price().data?.amount ?? '…';
    $('#out').textContent = price().reading ? 'yes' : 'no';
  });
  reader.read(price());

  // The notification carries no price. All it does is ask for a read.
  let notes = 0;
  $('#notify').onclick = () => {
    $('#truth').textContent = ++truth;
    $('#notes').textContent = ++notes;
    reader.read(price());
  };

  return () => { reader.cancel(price()); view.disconnect(); };
}

export async function check(stage, { click, text, until, sleep }) {
  const see = () => ({ shown: text('#shown'), truth: text('#truth'), notes: text('#notes'), reads: text('#reads'), out: text('#out') });
  const idle = (shown) => until(() => text('#shown') === shown && text('#out') === 'no', `${shown} drawn and no read out`);
  await idle('100');
  const first = see();
  click('#notify');                                    // none is out: this one starts a read, which sees 101
  await until(() => text('#reads') === '2', 'the read the first notification started');
  for (let i = 0; i < 5; i++) { await sleep(40); click('#notify'); }   // five more while it is out
  const asked = see();
  await until(() => text('#shown') === '101', 'the answer of the read that began before the others');
  const stale = see();                                 // the follow-up is out now, and no other
  await idle('106');
  const burst = see();
  click('#notify');                                    // none is out again: one read
  await idle('107');
  const single = see();
  const ok = first.reads === '1' && asked.reads === '2' && asked.notes === '6' && stale.reads === '3' && stale.out === 'yes'
    && burst.reads === '3' && burst.truth === '106' && single.reads === '4';
  return { ok, first, asked, stale, burst, single };
}
