// Lazy computed values and prepared values. Both count their runs here. A computed value runs on
// each read and keeps nothing; a prepared value is kept current while something reads it.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { track, settled } from '../../../gad/track.mjs';

const runs = { computed: 0, prepared: 0 };
class Memo extends Doc {
  static kind = 'lazy_memo';
  static computed = { shout() { runs.computed++; return this.data.text.toUpperCase(); } };
  static prepared = { words() { runs.prepared++; return this.data.text.split(' ').length; } };
}

export default async function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="reader">no reader</p>
    <p>computed runs: <output id="computed">0</output> · prepared runs: <output id="prepared">0</output>
      · prepared values torn down: <output id="teardowns">0</output></p>
    <div class="row"><button id="change">Change the data</button>
      <button id="mount">Mount a reader</button><button id="unmount">Unmount it</button></div>`;
  runs.computed = runs.prepared = 0;
  const store = new Store().register(Memo);
  const memo = store.local('lazy_memo', 'm', { text: 'one' });
  const torn_down = () => store.stats().prepared['lazy_memo.words']?.teardowns ?? 0;
  await settled();              // a reader that a run before Reset left is torn down by now
  const before = torn_down();   // the counter is the page's, so count from here

  // The counters are plain numbers: show them once everything queued has run.
  const show = async () => {
    await settled();
    stage.querySelector('#computed').textContent = runs.computed;
    stage.querySelector('#prepared').textContent = runs.prepared;
    stage.querySelector('#teardowns').textContent = torn_down() - before;
  };

  const host = stage.querySelector('#reader');
  let view = null;
  stage.querySelector('#change').onclick = () => { store.apply(memo, { data: { text: `${memo.data.text} more` } }); show(); };
  stage.querySelector('#mount').onclick = () => {
    // The reader reads each value twice in one draw.
    view ??= track(host, () => { host.textContent = `${memo.shout} / ${memo.shout} · ${memo.words} / ${memo.words} words`; });
    show();
  };
  stage.querySelector('#unmount').onclick = () => { view?.disconnect(); view = null; host.textContent = 'no reader'; show(); };

  return () => view?.disconnect();
}

export async function check(stage, { click, text, until }) {
  const counts = () => `${text('#computed')}/${text('#prepared')}/${text('#teardowns')}`;
  const after = async (button, want) => {
    click(button);
    await until(() => counts() === want, `${want} after ${button} (it shows ${counts()})`);
    return counts();
  };
  for (let i = 0; i < 5; i++) click('#change');
  await settled();
  await settled();
  const unread = counts();
  const mounted = await after('#mount', '2/1/0');
  const reader = text('#reader');
  const changed = await after('#change', '4/2/0');
  const unmounted = await after('#unmount', '4/2/1');
  click('#change');
  await settled();
  await settled();
  const idle = counts();
  const ok = unread === '0/0/0' && reader === 'ONE MORE MORE MORE MORE MORE / ONE MORE MORE MORE MORE MORE · 6 / 6 words' && idle === '4/2/1';
  return { ok, unread, mounted, reader, changed, unmounted, idle };
}
