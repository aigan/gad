// A slow old answer never overwrites a newer one. Each attempt of a request has a number. In
// mode `latest` a new read starts at once; the older attempt's answer, when it comes, is
// dropped, and whoever waited on the older read is answered by the newer one.
import { Doc, Store } from '../../../gad/doc.mjs';
import { request } from '../../../gad/request.mjs';
import { track } from '../../../gad/track.mjs';

class Search extends Doc { static kind = 'tx_search'; }
const WORDS = ['abacus', 'able', 'acorn', 'apple'];

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div class="row"><button class="slow">Search "a" (answers in 1.2 s)</button><button class="fast">Search "ab" (answers in 0.15 s)</button></div>
    <p class="hits value">no search yet</p>`;
  let query = '';
  let live = true;   // false once this run is undone: a load that answers then writes no line
  const search = request(Search, async () => {
    const q = query;
    log(`load for "${q}" started`);
    await new Promise((resolve) => setTimeout(resolve, q === 'a' ? 1200 : 150));   // it ignores the abort signal
    if (live) log(`load for "${q}" answered`);
    return { q, hits: WORDS.filter((word) => word.startsWith(q)) };
  }, { mode: 'latest' });

  const store = new Store().register(Search);
  const results = store.doc('tx_search', 'box');
  const view = track(stage.querySelector('.hits'), (host) => {
    if (results.data) host.textContent = `"${results.data.q}": ${results.data.hits.join(', ')}`;
  });

  const ask = async (q) => {
    query = q;
    await search.read(results);   // settles when the read that answers this call has landed
    if (live) log(`the caller that asked for "${q}" is answered; the doc holds "${results.data.q}"`);
  };
  stage.querySelector('.slow').onclick = () => ask('a');
  stage.querySelector('.fast').onclick = () => ask('ab');

  return () => { live = false; search.cancel(results); view.disconnect(); };
}

export async function check(stage, { click, text, until, sleep, lines }) {
  click('.slow');
  await until(() => lines().includes('load for "a" started'), 'the slow load running');
  click('.fast');
  await until(() => text('.hits') === '"ab": abacus, able', 'the fast answer drawn');
  await until(() => lines().length === 5, 'both callers answered');
  const early = lines().slice(0, 3).join(' | ');
  const callers = lines().slice(3).sort().join(' | ');
  await until(() => lines().includes('load for "a" answered'), 'the slow load answering late');
  await sleep(100);
  const late = { hits: text('.hits'), last: lines().at(-1), count: lines().length };
  const ok = early === 'load for "a" started | load for "ab" started | load for "ab" answered'
    && callers === 'the caller that asked for "a" is answered; the doc holds "ab" | the caller that asked for "ab" is answered; the doc holds "ab"'
    && late.hits === '"ab": abacus, able' && late.last === 'load for "a" answered' && late.count === 6;
  return { ok, early, callers, late };
}
