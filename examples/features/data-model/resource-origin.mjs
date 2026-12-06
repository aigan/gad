// One way to read a doc. Four docs get their data four ways: from the hub over the link, from
// a request (an async function of the page), from the page itself (local), and from other docs
// (derived). One function draws all four and cannot tell them apart.
import { Doc } from '../../../gad/doc.mjs';
import { request } from '../../../gad/request.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Note extends Doc { static kind = 'origin_note'; }       // fed by the link
class Quote extends Doc { static kind = 'origin_quote'; }     // fed by the request below
class Draft extends Doc { static kind = 'origin_draft'; }     // local
class Shout extends Doc {                                      // derived from the note
  static kind = 'origin_shout';
  static computed = { data() { const note = this.store.doc(Note, this.key).data; return note && { text: note.text.toUpperCase() }; } };
}

// A request-fed kind: `load` stands in for a fetch. It answers after 100 ms.
let loads = 0;
const quotes = request(Quote, async () => {
  const n = ++loads;                                           // counted when the load starts
  await new Promise((resolve) => setTimeout(resolve, 100));
  return { text: `answer ${n} of the loader` };
});

// The one draw. It reads data and state and knows nothing of where they come from.
function draw_row(li, doc) {
  li.dataset.state = doc.shown_state === 'normal' ? '' : doc.shown_state;
  li.textContent = `${doc.id}: ${doc.data ? doc.data.text : '…'}`;
}

export default function demo(stage) {
  stage.innerHTML = `<ul>
      <li id="link"></li><li id="request"></li><li id="local"></li><li id="derived"></li>
    </ul>
    <p class="row">
      <button id="commit">The source commits</button>
      <button id="again">Ask the loader again</button>
      <button id="apply">The page changes its own doc</button>
    </p>`;
  loads = 0;
  const world = make_world({ kinds: [Note, Quote, Draft, Shout], docs: [{ kind: 'origin_note', key: 'n1', data: { text: 'from the hub' } }] });
  const { store } = world.tab('ann');
  const draft = store.local(Draft, 'd1', { text: 'made in the page' });

  const docs = {
    link: () => store.doc(Note, 'n1'),
    request: () => { const quote = store.doc(Quote, 'q1'); quotes.read(quote); return quote; },   // a join: loads once
    local: () => draft,
    derived: () => store.doc(Shout, 'n1'),
  };
  const views = Object.entries(docs).map(([id, doc]) => track(stage.querySelector(`#${id}`), (li) => draw_row(li, doc())));

  let n = 1;
  stage.querySelector('#commit').onclick = () => world.source.commit([{ kind: 'origin_note', key: 'n1', patch: { text: `from the hub, version ${++n}` } }]);
  stage.querySelector('#again').onclick = () => quotes.read(store.doc(Quote, 'q1'), { mode: 'again' });
  stage.querySelector('#apply').onclick = () => store.apply(draft, { patch: { text: 'changed in the page' } });
  return () => { for (const view of views) view.disconnect(); quotes.cancel(store.doc(Quote, 'q1')); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const rows = () => texts('li').join(' | ');
  const first = 'origin_note#n1: from the hub | origin_quote#q1: answer 1 of the loader | origin_draft#d1: made in the page | origin_shout#n1: FROM THE HUB';
  await until(() => rows() === first, `the four rows (now: ${rows()})`);
  click('#commit');
  await until(() => text('#link') === 'origin_note#n1: from the hub, version 2' && text('#derived') === 'origin_shout#n1: FROM THE HUB, VERSION 2', 'the link-fed and derived rows');
  click('#again');
  await until(() => text('#request') === 'origin_quote#q1: answer 2 of the loader', 'the request-fed row');
  click('#apply');
  await until(() => text('#local') === 'origin_draft#d1: changed in the page', 'the local row');
  const states = [...stage.querySelectorAll('li')].map((li) => li.dataset.state);
  return { ok: states.every((state) => state === ''), rows: texts('li'), states };
}
