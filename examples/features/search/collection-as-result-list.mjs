// A result list is a collection the source fills. The range key says which results: here
// "<start>:<query>", three to a range. The page reads range keys; the rows are live docs.
import { Doc } from '../../../gad/doc.mjs';
import { Collection, collection_view } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { h } from '../../lib/h.mjs';

class Todo extends Doc { static kind = 'sr-todo'; }
class Results extends Collection { static kind = 'sr-results'; }
const NAMES = ['Milk', 'Mint', 'Bread', 'Miso', 'Millet', 'Mango', 'Mixed nuts'];
const PER_RANGE = 3;

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><input id="q" type="search" placeholder="type mi" aria-label="Search">
      <button id="more" hidden>More</button></div>
    <ul id="rows"></ul>
    <p class="muted">rows: <output id="count">0</output> · more to come: <output id="has-more">no</output></p>
    <div class="row"><button id="rename">The source renames Milk</button>
      <button id="add">The source adds Mint tea</button></div>`;
  const [q, more, list] = ['#q', '#more', '#rows'].map((id) => stage.querySelector(id));

  // The source side. It makes a range the first time a tab reads its key, from the todos it has.
  const keys = NAMES.map((_, i) => `t${i}`);
  const range = (key) => {
    const start = parseInt(key, 10);
    const query = key.slice(key.indexOf(':') + 1);
    const found = keys.filter((k) => world.source.view('sr-todo', k).data.name.toLowerCase().includes(query));
    return { kind: 'sr-results', key, data: { has_more: found.length > start + PER_RANGE },
      members: found.slice(start, start + PER_RANGE).map((k) => ({ kind: 'sr-todo', key: k })) };
  };
  const world = make_world({
    kinds: [Todo, Results],
    docs: NAMES.map((name, i) => ({ kind: 'sr-todo', key: `t${i}`, data: { name } })),
    source: { kinds: ['sr-results'],
      load({ kind, key }) { if (kind === 'sr-results' && !world.source.view(kind, key)) world.source.commit([range(key)]); } },
  });
  const ann = world.tab('ann');

  // The page side. A view reads the range keys asked for so far as one list.
  let view = null;
  let ranges = 0;
  const drawn = track(list, () => {
    const rows = view?.combined()?.rows ?? [];          // nothing until the first range arrives
    list.replaceChildren(...rows.map((row) => h('li', {}, row.doc.data?.name ?? '…')));
    more.hidden = !view?.has_more;                      // data.has_more of the last range
    stage.querySelector('#count').textContent = rows.length;
    stage.querySelector('#has-more').textContent = view?.has_more ? 'yes' : 'no';
  });
  const read = (count) => {
    const query = q.value.trim().toLowerCase();
    const old = view;
    ranges = count;
    view = query ? collection_view(ann.store, 'sr-results', Array.from({ length: ranges }, (_, i) => `${i * PER_RANGE}:${query}`)) : null;
    old?.dispose();                                     // the ranges only the old view read are released
    drawn.request_update();
  };
  q.oninput = () => read(1);
  more.onclick = () => read(ranges + 1);

  // The source changes a todo, then adds one and makes again each range it has made.
  stage.querySelector('#rename').onclick = () => world.source.commit([{ kind: 'sr-todo', key: 't0', patch: { name: 'Milk, oat' } }]);
  stage.querySelector('#add').onclick = (event) => {
    event.target.disabled = true;
    keys.push('t7');
    world.source.commit([{ kind: 'sr-todo', key: 't7', data: { name: 'Mint tea' } }]);
    for (const id of world.source.docs.keys()) if (id.startsWith('sr-results/')) world.source.commit([range(id.slice('sr-results/'.length))]);
  };

  return () => { drawn.disconnect(); view?.dispose(); world.stop(); };
}

export async function check(stage, { click, type, text, texts, until }) {
  type('#q', 'mi');
  await until(() => texts('#rows li').join() === 'Milk,Mint,Miso', 'the first range drawn');
  const first = { count: text('#count'), more: text('#has-more'), button: !stage.querySelector('#more').hidden };
  click('#more');
  await until(() => texts('#rows li').join() === 'Milk,Mint,Miso,Millet,Mixed nuts', 'the second range drawn');
  const second = { count: text('#count'), more: text('#has-more'), button: !stage.querySelector('#more').hidden };
  click('#rename');
  await until(() => texts('#rows li')[0] === 'Milk, oat', 'the renamed row drawn');
  click('#add');
  await until(() => texts('#rows li').at(-1) === 'Mint tea', 'the added row drawn');
  const last = texts('#rows li');
  return { ok: first.count === '3' && first.more === 'yes' && first.button && second.count === '5' && second.more === 'no' && !second.button && last.length === 6, first, second, last };
}
