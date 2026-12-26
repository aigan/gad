// A ceiling on how many docs a store holds. This store's ceiling is 20 (the default is
// DOC_CEILING, 10,000). A loop that keeps reading new keys passes it: stats() then carries a
// warning, and the console is told once.
import { Doc } from '../../../gad/doc.mjs';
import { Store, DOC_CEILING } from '../../../gad/store.mjs';

class Note extends Doc { static kind = 'note'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="more">A loop reads 10 new notes</button></div>
    <p class="muted">docs: <output id="docs">0</output> of a ceiling of <output id="ceiling"></output> (default ${DOC_CEILING})</p>
    <p>stats().warning: <output id="warning">none</output></p>
    <p class="muted">console.warn calls: <output id="heard">0</output></p>`;
  // A store with a source that answers nothing is enough: a doc counts from its first read.
  const store = new Store({ ceiling: 20, source: { sub() {}, unsub() {} } }).register(Note);

  // Count what the console hears, and pass it on.
  const warn = console.warn;
  let heard = 0;
  console.warn = (...args) => { stage.querySelector('#heard').textContent = ++heard; warn(...args); };

  let next = 0;
  stage.querySelector('#more').onclick = () => {
    for (let i = 0; i < 10; i++) store.doc('note', `n${next++}`);
    const stats = store.stats();
    stage.querySelector('#docs').textContent = stats.docs;
    stage.querySelector('#warning').textContent = stats.warning ?? 'none';
  };
  stage.querySelector('#ceiling').textContent = store.stats().ceiling;
  return () => { console.warn = warn; };
}

export async function check(stage, { click, text }) {
  click('#more'); click('#more');
  const at20 = { warning: text('#warning'), heard: text('#heard') };
  click('#more');
  const at30 = { warning: text('#warning'), heard: text('#heard') };
  click('#more');
  const at40 = { warning: text('#warning'), heard: text('#heard') };
  const ok = at20.warning === 'none' && at20.heard === '0'
    && at30.warning === '30 docs, past the ceiling of 20: note 30' && at30.heard === '1'
    && at40.warning === '40 docs, past the ceiling of 20: note 40' && at40.heard === '1';
  return { ok, at20, at30, at40 };
}
