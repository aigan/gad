// A patch keeps identity. The source patches one of three nested objects; the doc's new data is
// a new frozen object that shares the two the patch did not touch. Compared here with ===.
// An action's change reaches the tab as the whole doc, and then all three are new.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Board extends Doc { static kind = 'board'; }

export default function demo(stage) {
  stage.innerHTML = `
    <ul id="rows"></ul>
    <p class="muted">data itself: <output id="root">not patched yet</output> · frozen: <output id="all-frozen"></output>
      · draws: <output id="draws">0</output></p>
    <div class="row"><button id="patch">The source patches row b</button>
      <button id="equal">The source sends an equal patch</button>
      <button id="act">An action changes row b</button></div>`;
  const world = make_world({
    kinds: [Board],
    docs: [{ kind: 'board', key: 'main', data: { a: { votes: 1 }, b: { votes: 1 }, c: { votes: 1 } } }],
    actions: { board: { vote(params, tx) { tx.set(this, { b: { votes: this.data.b.votes + 1 } }); } } },
  });
  const { store } = world.tab('ann');

  let before = null;   // the data as it was when a change was last asked for
  let draws = 0;
  const host = stage.querySelector('#rows');
  const view = track(host, () => {
    const [data] = need(store.doc('board', 'main').data);
    const versus = (now, then) => (before === null ? '' : now === then ? ' · same object' : ' · new object');
    host.replaceChildren(...Object.keys(data).map((key) => Object.assign(document.createElement('li'),
      { id: key, textContent: `${key}: ${data[key].votes} votes${versus(data[key], before?.[key])}` })));
    if (before !== null) stage.querySelector('#root').textContent = data === before ? 'same object' : 'new object';
    stage.querySelector('#all-frozen').textContent = Object.isFrozen(data) && Object.isFrozen(data.b);
    stage.querySelector('#draws').textContent = ++draws;
  });

  // A patch names only what changes (RFC 7396). The hub sends it on as a patch.
  const board = () => store.doc('board', 'main').data;
  const commit = (votes) => world.source.commit([{ kind: 'board', key: 'main', patch: { b: { votes } } }]);
  stage.querySelector('#patch').onclick = () => { before = board(); commit(before.b.votes + 1); };
  stage.querySelector('#equal').onclick = () => commit(board().b.votes);
  stage.querySelector('#act').onclick = () => { before = board(); store.doc('board', 'main').action('vote', {}, { queue: true }); };

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until, sleep }) {
  await until(() => texts('#rows li').length === 3, 'the board drawn');
  click('#patch');
  await until(() => text('#b') === 'b: 2 votes · new object', 'the patch drawn');
  const patched = { rows: texts('#rows li'), root: text('#root'), frozen: text('#all-frozen'), draws: text('#draws') };
  click('#equal');
  await sleep(150);   // nothing is expected to happen: give the equal patch time to arrive
  const equal = { rows: texts('#rows li'), draws: text('#draws') };
  click('#act');
  await until(() => text('#b') === 'b: 3 votes · new object', 'the action drawn');
  const acted = texts('#rows li');
  const ok = patched.rows.join('|') === 'a: 1 votes · same object|b: 2 votes · new object|c: 1 votes · same object'
    && patched.root === 'new object' && patched.frozen === 'true' && patched.draws === '2' && equal.draws === '2'
    && acted.join('|') === 'a: 1 votes · new object|b: 3 votes · new object|c: 1 votes · new object';
  return { ok, patched, equal, acted };
}
