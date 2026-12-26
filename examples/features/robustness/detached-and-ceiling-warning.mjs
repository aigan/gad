// Two guards against work that runs away. detached() starts work that follows its own reads: the
// host that started it is not drawn again when those change. And a store that holds more docs
// than its ceiling (5 here, 10,000 by default) says so in stats() and once on the console.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { detached } from '../../../gad/engine.mjs';
import { track } from '../../../gad/track.mjs';

class Note extends Doc { static kind = 'note'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="line"></p>
    <p class="muted">host draws: <output id="draws"></output> · runs of the detached work: <output id="runs">0</output>, last saw "<output id="saw"></output>"</p>
    <div class="row"><button id="feed">Change what the detached work reads</button><button id="title">Change what the host reads</button></div>
    <p>stats().warning: <output id="warning">none</output></p>
    <p class="muted">docs: <output id="docs">0</output> of a ceiling of 5 · console.warn heard: <output id="heard">0</output></p>
    <div class="row"><button id="more">A loop reads 3 new notes</button></div>`;
  const count = (id) => { const out = stage.querySelector(id); out.textContent = Number(out.textContent) + 1; };
  const store = new Store({ ceiling: 5, source: { sub() {}, unsub() {} } }).register(Note);
  const title = store.local('note', 'title', { text: 'Monday' });
  const feed = store.local('note', 'feed', { text: 'a' });

  const line = stage.querySelector('#line');
  let work = null;
  let draws = 0;
  const view = track(line, () => {
    line.textContent = title.data.text;
    stage.querySelector('#draws').textContent = ++draws;
    // Started from inside the draw, yet apart from it: the draw does not record what it reads.
    work ??= detached('feed watcher', () => { stage.querySelector('#saw').textContent = feed.data.text; count('#runs'); });
  });
  stage.querySelector('#feed').onclick = () => store.apply(feed, { patch: { text: `${feed.data.text}a` } });
  stage.querySelector('#title').onclick = () => store.apply(title, { patch: { text: title.data.text === 'Monday' ? 'Tuesday' : 'Monday' } });

  const warn = console.warn;                          // count the store's warnings on the console, and pass every one on
  console.warn = (...args) => { if (String(args[0]).startsWith('gad store:')) count('#heard'); warn(...args); };
  let next = 0;
  stage.querySelector('#more').onclick = () => {
    for (let i = 0; i < 3; i++) store.doc('note', `n${next++}`);
    const stats = store.stats();
    stage.querySelector('#docs').textContent = stats.docs;
    stage.querySelector('#warning').textContent = stats.warning ?? 'none';
  };
  return () => { console.warn = warn; work.dispose(); view.disconnect(); };
}

export async function check(stage, { click, text, until }) {
  const work = () => `draws ${text('#draws')}, runs ${text('#runs')}, saw ${text('#saw')}, line ${text('#line')}`;
  const saw = { first: work() };
  click('#feed'); click('#feed');
  await until(() => text('#runs') === '3', 'the detached work run again');
  saw.fed = work();
  click('#title');
  await until(() => text('#line') === 'Tuesday', 'the host drawn again');
  saw.titled = work();
  const store = () => `docs ${text('#docs')}, heard ${text('#heard')}, ${text('#warning')}`;
  click('#more');
  saw.three = store();
  click('#more');
  saw.six = store();
  click('#more');
  saw.nine = store();
  const ok = saw.first === 'draws 1, runs 1, saw a, line Monday' && saw.fed === 'draws 1, runs 3, saw aaa, line Monday'
    && saw.titled === 'draws 2, runs 3, saw aaa, line Tuesday' && saw.three === 'docs 3, heard 0, none'
    && saw.six === 'docs 6, heard 1, 6 docs, past the ceiling of 5: note 6' && saw.nine === 'docs 9, heard 1, 9 docs, past the ceiling of 5: note 9';
  return { ok, ...saw };
}
