// One way to read a doc. Four docs get their data four ways: from a source that has it, from a
// source that gets it when it is first subscribed, from the page itself (local), and from other
// docs (derived). One function draws all four and cannot tell them apart.
import { Doc } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Note extends Doc { static kind = 'origin_note'; }       // its source has it
class Quote extends Doc { static kind = 'origin_quote'; }     // its source gets it, below
class Draft extends Doc { static kind = 'origin_draft'; }     // local
class Shout extends Doc {                                      // derived from the note
  static kind = 'origin_shout';
  static computed = { data() { const note = this.store.doc(Note, this.key).data; return note && { text: note.text.toUpperCase() }; } };
}

// The one draw. It reads data and state and knows nothing of where they come from.
function draw_row(li, doc) {
  li.dataset.state = doc.shown_state === 'normal' ? '' : doc.shown_state;
  li.textContent = `${doc.id}: ${doc.data ? doc.data.text : '…'}`;
}

export default function demo(stage) {
  stage.innerHTML = `<ul>
      <li id="link"></li><li id="loaded"></li><li id="local"></li><li id="derived"></li>
    </ul>
    <p class="row">
      <button id="commit">The source commits</button>
      <button id="requote">The quote changes</button>
      <button id="apply">The page changes its own doc</button>
    </p>`;
  // `load` runs when a doc is subscribed, and the page is answered once it ends: a fetch, say. It takes 100 ms.
  let quoted = 0;
  const quote = () => world.source.commit([{ kind: 'origin_quote', key: 'q1', data: { text: `quote ${++quoted}` } }]);
  const world = make_world({
    kinds: [Note, Quote, Draft, Shout], docs: [{ kind: 'origin_note', key: 'n1', data: { text: 'from the hub' } }],
    source: { kinds: ['origin_quote'], async load({ kind }) {
      if (kind !== 'origin_quote' || quoted) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
      quote();
    } },
  });
  const { store } = world.tab('ann');
  const draft = store.local(Draft, 'd1', { text: 'made in the page' });

  const docs = {
    link: () => store.doc(Note, 'n1'),
    loaded: () => store.doc(Quote, 'q1'),
    local: () => draft,
    derived: () => store.doc(Shout, 'n1'),
  };
  const views = Object.entries(docs).map(([id, doc]) => track(stage.querySelector(`#${id}`), (li) => draw_row(li, doc())));

  let n = 1;
  stage.querySelector('#commit').onclick = () => world.source.commit([{ kind: 'origin_note', key: 'n1', patch: { text: `from the hub, version ${++n}` } }]);
  stage.querySelector('#requote').onclick = quote;
  stage.querySelector('#apply').onclick = () => store.apply(draft, { patch: { text: 'changed in the page' } });
  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const rows = () => texts('li').join(' | ');
  const first = 'origin_note#n1: from the hub | origin_quote#q1: quote 1 | origin_draft#d1: made in the page | origin_shout#n1: FROM THE HUB';
  await until(() => rows() === first, `the four rows (now: ${rows()})`);
  click('#commit');
  await until(() => text('#link') === 'origin_note#n1: from the hub, version 2' && text('#derived') === 'origin_shout#n1: FROM THE HUB, VERSION 2', 'the first row and the one derived from it');
  click('#requote');
  await until(() => text('#loaded') === 'origin_quote#q1: quote 2', 'the row of the quote');
  click('#apply');
  await until(() => text('#local') === 'origin_draft#d1: changed in the page', 'the local row');
  const states = [...stage.querySelectorAll('li')].map((li) => li.dataset.state);
  return { ok: states.every((state) => state === ''), rows: texts('li'), states };
}
