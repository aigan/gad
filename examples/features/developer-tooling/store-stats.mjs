// store.stats(): what the store holds. A host draws three books; each row reads a computed
// value (run on every read) and a prepared value (run once, then kept). Closing the list
// releases the docs, and the numbers say so.
import { Doc } from '../../../gad/doc.mjs';
import { track, settled } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Book extends Doc {
  static kind = 'statbook';   // a kind name of this demo's own: these counters are kept by kind name
  static computed = { shout() { return this.data?.title.toUpperCase(); } };
  static prepared = { words() { return this.data?.title.split(' ').length; } };
}
const KEYS = ['b1', 'b2', 'b3'];

export default function demo(stage) {
  stage.innerHTML = `
    <ul id="list"></ul>
    <div class="row"><button id="close">Close the list</button><button id="open">Open the list</button><button id="ask">Ask stats()</button></div>
    <table><tbody id="stats"></tbody></table>`;
  // `max_idle: 0` releases immediately when the list closes so `stats()` shows the released `updating` state.
  const world = make_world({ kinds: [Book], store: { max_idle: 0 }, docs: ['Dune', 'The Hobbit', 'A Wizard of Earthsea'].map((title, i) => ({ kind: 'statbook', key: KEYS[i], data: { title } })) });
  const { store } = world.tab('ann');

  const list = stage.querySelector('#list');
  const view = track(list, () => {
    list.replaceChildren(...KEYS.map((key) => {
      const book = store.doc('statbook', key);
      return Object.assign(document.createElement('li'), { textContent: book.data ? `${book.shout} (${book.words} words)` : '…' });
    }));
  });

  // One call, a plain object. The demo draws a few of its numbers as rows. The counters of a
  // computed or prepared value are kept by kind name for the whole page, so Reset does not zero them.
  const show = () => {
    const s = store.stats();
    const words = s.prepared['statbook.words'] ?? { starts: 0, teardowns: 0 };
    const rows = [
      ['docs', s.docs], ['observed', s.observed],
      ['states', Object.entries(s.kinds.statbook?.states ?? {}).map(([state, n]) => `${state} ${n}`).join(', ')],
      ['most hits', Object.entries(s.hits).slice(0, 1).map(([id, n]) => `${id}: ${n}`).join()],
      ['shout reads', s.computed['statbook.shout']?.reads ?? 0],
      ['words started', words.starts], ['words torn down', words.teardowns], ['words running now', words.starts - words.teardowns],
    ];
    stage.querySelector('#stats').innerHTML = rows.map(([name, value]) => `<tr><th>${name}</th><td id="${name.replaceAll(' ', '-')}">${value}</td></tr>`).join('');
  };
  const then_show = (act) => async () => { act(); await settled(); show(); };
  stage.querySelector('#close').onclick = then_show(() => view.disconnect());
  stage.querySelector('#open').onclick = then_show(() => view.connect());
  stage.querySelector('#ask').onclick = show;
  show();
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  await until(() => texts('#list li').at(-1) === 'A WIZARD OF EARTHSEA (4 words)', 'the books drawn');
  click('#ask');
  const read = () => ({ docs: text('#docs'), observed: text('#observed'), states: text('#states'), running: text('#words-running-now'), reads: Number(text('#shout-reads')) });
  const open = read();
  click('#close');
  await until(() => text('#observed') === '0' && text('#words-running-now') === '0', 'the docs released');
  const closed = read();
  click('#open');
  await until(() => text('#observed') === '3', 'the docs held again');
  const again = read();
  const ok = open.docs === '3' && open.observed === '3' && open.states === 'normal 3' && open.running === '3' && open.reads >= 3
    && closed.docs === '3' && closed.states === 'updating 3' && again.running === '3' && again.reads > closed.reads;
  return { ok, open, closed, again };
}
