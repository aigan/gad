// Declared relations. A doc's data holds keys; the kind says which field refers to which kind.
// Reading the field gives the docs, so this draw walks project → board → cards and never
// looks a key up itself.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Card extends Doc { static kind = 'card'; }
class Board extends Doc { static kind = 'board'; static relations = { cards: { kind: 'card', many: true } }; }
class Project extends Doc { static kind = 'project'; static relations = { board: { kind: 'board' } }; }

export default function demo(stage) {
  stage.innerHTML = `
    <section class="tab" id="graph"></section>
    <p class="row"><label>data.cards of board#b1 <input id="keys" value="c1,c2"></label></p>
    <p class="muted">The source holds c1, c2 and c3.</p>`;
  const world = make_world({
    kinds: [Card, Board, Project],
    docs: [
      { kind: 'project', key: 'p1', data: { name: 'Garden', board: 'b1' } },        // one key
      { kind: 'board', key: 'b1', data: { name: 'This week', cards: ['c1', 'c2'] } }, // a list of keys
      { kind: 'card', key: 'c1', data: { title: 'Sow beans' } },
      { kind: 'card', key: 'c2', data: { title: 'Mend the fence' } },
      { kind: 'card', key: 'c3', data: { title: 'Order compost' } },
    ],
  });
  const { store } = world.tab('ann');

  const host = stage.querySelector('#graph');
  const view = track(host, () => {
    const project = store.doc('project', 'p1');
    const [board] = need(project.board);          // a board doc
    const [cards] = need(board.cards);            // an array of card docs
    host.innerHTML = '<h4></h4><p class="board"></p><ul></ul>';
    host.querySelector('h4').textContent = `${project.id}: ${project.data.name}`;
    host.querySelector('.board').textContent = `${board.id}: ${board.data.name}`;
    host.querySelector('ul').replaceChildren(...cards.map((card) =>
      Object.assign(document.createElement('li'), { textContent: `${card.id}: ${card.data.title}` })));
  });

  // The built-in `set` action writes the keys. The relation follows them.
  stage.querySelector('#keys').onchange = (e) => {
    const cards = e.target.value.split(',').map((key) => key.trim()).filter(Boolean);
    store.doc('board', 'b1').action('set', { cards }, { queue: true });
  };
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { type, text, texts, until }) {
  await until(() => texts('#graph li').length === 2, 'the first graph');
  const first = [text('#graph h4'), text('#graph .board'), ...texts('#graph li')];
  type('#keys', 'c3, c1');
  await until(() => texts('#graph li').join() === 'card#c3: Order compost,card#c1: Sow beans', 'the cards following the keys');
  const ok = first.join('|') === 'project#p1: Garden|board#b1: This week|card#c1: Sow beans|card#c2: Mend the fence';
  return { ok, first, after: texts('#graph li') };
}
