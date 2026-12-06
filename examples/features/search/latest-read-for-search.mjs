// A search-as-you-type whose answers come back out of order: this slow "server" takes 600 ms for
// one letter, 300 ms for two and 50 ms for more. One doc holds the answer of the box. No hub.
import { Doc, Store } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { request } from '../../../gad/request.mjs';

class Answer extends Doc { static kind = 'search-answer'; }
const WORDS = ['milk', 'millet', 'mint', 'miso', 'mango', 'bread'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div class="row">
      <input id="q" type="search" placeholder="type m, i, l" aria-label="Search">
      <label>read mode <select id="mode"><option>latest</option><option>again</option></select></label>
    </div>
    <p class="value" id="hits">…</p>
    <p class="muted">reads started: <output id="started">0</output> · answers drawn: <output id="drawn"></output></p>`;
  const [q, mode, hits] = ['#q', '#mode', '#hits'].map((id) => stage.querySelector(id));
  const store = new Store().register(Answer);
  let started = 0;
  let stopped = false;                                  // Reset: a load still out says nothing more

  // The reader of the kind: how one answer is loaded. `signal` aborts when a newer read took over.
  const answers = request(Answer, async (key, { signal }) => {
    const text = q.value;
    stage.querySelector('#started').textContent = ++started;
    await sleep(text.length === 1 ? 600 : text.length === 2 ? 300 : 50);
    if (!stopped) log(`the answer for "${text}" came back: ${signal.aborted ? 'dropped' : 'kept'}`);
    return { text, words: WORDS.filter((word) => word.startsWith(text)) };
  });

  // The draw reads the doc and nothing else. It notes each answer it drew.
  const drawn = [];
  const view = track(hits, () => {
    const answer = store.doc('search-answer', 'box').data;
    if (!answer) return;
    hits.textContent = answer.words.join(' ') || 'nothing';
    if (drawn.at(-1) !== answer.text) drawn.push(answer.text);
    stage.querySelector('#drawn').textContent = drawn.join(' → ');
  });

  // Each keystroke asks for a read. `latest` starts it at once and drops the one before;
  // `again` lets the one before land first and then reads once more.
  q.oninput = () => answers.read(store.doc('search-answer', 'box'), { mode: mode.value });
  mode.onchange = () => { q.value = ''; drawn.length = 0; stage.querySelector('#drawn').textContent = ''; };

  return () => { stopped = true; view.disconnect(); answers.cancel(store.doc('search-answer', 'box')); };
}

export async function check(stage, { type, text, until, lines }) {
  // Types one more letter; `wait` waits until its read has started, as a reader's pause between keys does.
  const key = async (value, wait) => {
    const from = Number(text('#started'));
    type('#q', value);
    if (wait) await until(() => Number(text('#started')) > from, `the read for ${value} started`);
  };
  const typed = async (mode) => {
    type('#mode', mode);
    await key('m', true);
    await key('mi', mode === 'latest');
    await key('mil', mode === 'latest');
    await until(() => text('#drawn').endsWith('mil'), `the answer for mil drawn (${mode})`);
    return text('#drawn');
  };
  const latest = await typed('latest');
  await until(() => lines().length === 3, 'all three answers back');
  // "mil" came back first and was kept; "mi" and "m" came back after it and were dropped.
  const after = { drawn: text('#drawn'), hits: text('#hits'), log: lines().map((line) => line.replace('the answer for ', '').replace(' came back:', '')) };
  const again = await typed('again');
  return { ok: latest === 'mil' && after.drawn === 'mil' && after.hits === 'milk millet'
    && after.log.join() === '"mil" kept,"mi" dropped,"m" dropped' && again === 'm → mil', latest, after, again, log: lines() };
}
