// One host, one recording, however often it is connected. The line is moved between two
// columns: each move disconnects and connects it. The doc is still subscribed once, and one
// change to it draws the line once, not once per move.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { track } from '../../../gad/track.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="tabs"><section class="tab" id="left"><h4>left</h4><p class="value" id="line"></p></section>
      <section class="tab" id="right"><h4>right</h4></section></div>
    <p class="muted">draws: <output id="draws"></output> · sub calls: <output id="subs">0</output> · unsub calls: <output id="unsubs">0</output></p>
    <div class="row"><button id="move">Move the line to the other column</button>
      <button id="again">Call connect() again</button><button id="edit">Bo edits the name</button></div>`;
  // A stand-in source that counts what the store asks of it.
  const count = (id) => { const out = stage.querySelector(id); out.textContent = Number(out.textContent) + 1; };
  const store = new Store({ source: { sub: () => count('#subs'), unsub: () => count('#unsubs') } }).register(Item);
  store.net.link = 'up';
  const item = store.doc('item', 'i1');
  store.set_facts(item, { subscribed: true, live: true });
  store.apply(item, { data: { name: 'Milk 1' } });

  const line = stage.querySelector('#line');
  const view = track(line, () => { line.textContent = store.doc('item', 'i1').data.name; });
  const show = () => { stage.querySelector('#draws').textContent = view.draws; };
  show();

  stage.querySelector('#move').onclick = () => {
    const to = line.parentElement.id === 'left' ? '#right' : '#left';
    view.disconnect();
    stage.querySelector(to).append(line);
    view.connect();                                    // draws now, with a new recording
    show();
  };
  stage.querySelector('#again').onclick = () => { view.connect(); show(); };   // already connected: nothing happens
  let n = 1;
  stage.querySelector('#edit').onclick = async () => { store.apply(item, { patch: { name: `Milk ${++n}` } }); await null; show(); };
  return () => view.disconnect();
}

export async function check(stage, { click, text, until, sleep }) {
  const now = () => `${text('#line')}, draws ${text('#draws')}, subs ${text('#subs')}, unsubs ${text('#unsubs')}`;
  const saw = { first: now() };
  for (let i = 0; i < 10; i++) click('#move');
  click('#again'); click('#again');
  await sleep(50);                                     // time for a release check, were one owed
  saw.moved = now();
  click('#edit');
  await until(() => text('#draws') === '12', 'one more draw');
  await sleep(50);
  saw.edited = now();
  const ok = saw.first === 'Milk 1, draws 1, subs 1, unsubs 0' && saw.moved === 'Milk 1, draws 11, subs 1, unsubs 0'
    && saw.edited === 'Milk 2, draws 12, subs 1, unsubs 0' && stage.querySelector('#line').parentElement.id === 'left';
  return { ok, ...saw };
}
