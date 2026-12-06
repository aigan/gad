// Cancel a superseded request. The result doc is fed by a `request` in mode `latest`: each read
// aborts the one before it. The loader is slow, and slower for a shorter term, so an older answer
// comes back after a newer one. This loader returns it all the same, and the request drops it.
import { Doc, Store } from '../../../gad/doc.mjs';
import { request } from '../../../gad/request.mjs';
import { track } from '../../../gad/track.mjs';

class Matches extends Doc { static kind = 'matches'; }
const WORDS = ['apple', 'apricot', 'avocado', 'banana', 'blueberry', 'cherry'];

export default function demo(stage, { log, sleep }) {
  stage.innerHTML = `
    <div class="row"><input id="term" aria-label="Search term" placeholder="type: a, ap, apr"></div>
    <p id="hits" class="muted">nothing searched</p>
    <p class="muted">reads started: <output id="started">0</output> · aborted: <output id="aborted">0</output>
      · landed: <output id="landed">0</output> · late answers ignored: <output id="ignored">0</output></p>`;
  let stopped = false;                                    // set by Reset: a load still running then counts nothing
  const count = (what, n, term) => {
    if (stopped) return;
    const out = stage.querySelector(`#${what}`);
    out.textContent = Number(out.textContent) + 1;
    log(`read ${n} "${term}": ${what}`);
  };
  const store = new Store().register(Matches);
  const field = stage.querySelector('#term');

  // The loader: what a fetch would be. `signal` aborts when a newer read replaces this one, and a
  // real loader hands it to fetch. This one runs to its end, to show what happens to a late answer.
  let reads = 0;
  const search = request(Matches, async (key, { signal }) => {
    const term = field.value;
    const n = ++reads;
    let landed = false;
    count('started', n, term);
    signal.addEventListener('abort', () => { if (!landed) count('aborted', n, term); });
    await sleep(Math.max(150, 600 - 150 * term.length));
    landed = !signal.aborted;
    count(landed ? 'landed' : 'ignored', n, term);
    return { term, hits: term ? WORDS.filter((word) => word.startsWith(term)) : [] };
  }, { mode: 'latest' });

  // The draw reads the doc. It knows nothing of attempts: it sees only what landed.
  const host = stage.querySelector('#hits');
  const view = track(host, () => {
    const data = store.doc('matches', 'box').data;
    if (data) host.textContent = `"${data.term}": ${data.hits.join(', ') || 'no match'}`;
  });
  field.oninput = () => search.read(store.doc('matches', 'box'));

  return () => { stopped = true; search.cancel(store.doc('matches', 'box')); view.disconnect(); };
}

export async function check(stage, { type, text, until, sleep }) {
  for (const term of ['a', 'ap', 'apr']) { type('#term', term); await sleep(40); }
  await until(() => text('#landed') === '1' && text('#ignored') === '2', 'the last read landed and both late answers came', 3000);
  await sleep(100);
  const saw = { hits: text('#hits'), started: text('#started'), aborted: text('#aborted'), landed: text('#landed'), ignored: text('#ignored') };
  return { ok: saw.hits === '"apr": apricot' && saw.started === '3' && saw.aborted === '2' && saw.landed === '1' && saw.ignored === '2', ...saw };
}
