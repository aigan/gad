// A search-as-you-type whose answers come back out of order: the source takes 600 ms for one
// letter, 300 ms for two and 50 ms for more. Each text has a doc of its own, so a late answer
// lands where nobody looks, and the draw only reads the doc of the text in the box.
import { Doc } from '../../../gad/doc.mjs';
import { world as reactive } from '../../../gad/engine.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Answer extends Doc { static kind = 'search_answer'; }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div class="row">
      <input id="q" type="search" placeholder="type m, i, l" aria-label="Search">
      <button id="add">Add "mustard"</button>
    </div>
    <p class="value" id="hits">…</p>
    <p class="muted">searches: <output id="searches">0</output> · answers drawn: <output id="drawn"></output></p>`;
  const [q, hits, drawn] = ['#q', '#hits', '#drawn'].map((id) => stage.querySelector(id));
  let stopped = false;                                  // Reset: a search still running says nothing more

  // The source: it searches when a text is first subscribed, and commits what it found.
  const words = ['milk', 'millet', 'mint', 'miso', 'mango', 'bread'];
  const find = (text) => words.filter((word) => word.startsWith(text));
  const answered = new Set();
  let searches = 0;
  const world = make_world({ kinds: [Answer], source: { kinds: ['search_answer'], async load({ key: text }) {
    if (answered.has(text)) return;
    stage.querySelector('#searches').textContent = ++searches;
    await sleep(text.length === 1 ? 600 : text.length === 2 ? 300 : 50);
    answered.add(text);
    world.source.commit([{ kind: 'search_answer', key: text, data: { words: find(text) } }]);
    if (!stopped) log(`the answer for "${text}" came`);
  } } });
  const { store } = world.tab('ann');

  // The box is state, and the draw reads it: another text is another doc.
  const box = reactive.observable({ text: '' });
  const shown = [];
  const view = track(hits, () => {
    const answer = box.text && store.doc('search_answer', box.text).data;
    if (!answer) return;
    hits.textContent = answer.words.join(' ') || 'nothing';
    if (shown.at(-1) !== box.text) shown.push(box.text);
    drawn.textContent = shown.join(' → ');
  });
  q.oninput = () => { box.text = q.value; };

  stage.querySelector('#add').onclick = () => {
    if (words.includes('mustard')) return;
    words.push('mustard');
    world.source.commit([...answered].map((text) => ({ kind: 'search_answer', key: text, data: { words: find(text) } })));
  };
  return () => { stopped = true; view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, until, lines }) {
  for (const [n, typed] of ['m', 'mi', 'mil'].entries()) {
    type('#q', typed);
    await until(() => text('#searches') === String(n + 1), `the search for ${typed} started`);
  }
  await until(() => lines().length === 3, 'all three answers back');
  const late = { drawn: text('#drawn'), hits: text('#hits'), log: lines().join(', ') };
  type('#q', 'm');
  await until(() => text('#drawn') === 'mil → m', 'the answer for m, already here');
  const back = { hits: text('#hits'), searches: text('#searches') };
  click('#add');
  await until(() => text('#hits').endsWith('mustard'), 'the new word');
  const ok = late.drawn === 'mil' && late.hits === 'milk millet'
    && late.log === 'the answer for "mil" came, the answer for "mi" came, the answer for "m" came'
    && back.hits === 'milk millet mint miso mango' && back.searches === '3';
  return { ok, late, back, hits: text('#hits') };
}
