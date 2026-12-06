// A list held in a doc's data keeps its order and is replaced whole. The built-in action `set`
// merges its params into the data: an object is merged key by key, an array is not merged at all.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p>tags: <output id="tags"></output></p>
    <p>shelf: <output id="shelf"></output></p>
    <div class="row">
      <button id="set-tags">Set tags to ["organic", "cold"]</button>
      <button id="set-shelf">Set shelf to {"row": 2}</button>
    </div>`;
  const world = make_world({
    kinds: [Item],
    docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk', tags: ['dairy', 'cold', 'daily'], shelf: { aisle: 3, row: 1 } } }],
  });
  const ann = world.tab('ann');
  const item = () => ann.store.doc('item', 'i1');

  const host = stage.querySelector('#tags');
  const view = track(host, () => {
    const [data] = need(item().data);
    host.textContent = JSON.stringify(data.tags);
    stage.querySelector('#shelf').textContent = JSON.stringify(data.shelf);
  });

  // The array arrives as written: two tags in this order, and nothing left of the three before.
  stage.querySelector('#set-tags').onclick = () => item().action('set', { tags: ['organic', 'cold'] }, { queue: true });
  // The object keeps the key the patch does not name.
  stage.querySelector('#set-shelf').onclick = () => item().action('set', { shelf: { row: 2 } }, { queue: true });

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  await until(() => text('#tags') === '["dairy","cold","daily"]', 'the seeded tags');
  click('#set-tags');
  await until(() => text('#tags') !== '["dairy","cold","daily"]', 'the tags written');
  click('#set-shelf');
  await until(() => text('#shelf') !== '{"aisle":3,"row":1}', 'the shelf written');
  const saw = { tags: text('#tags'), shelf: text('#shelf') };
  return { ok: saw.tags === '["organic","cold"]' && saw.shelf === '{"aisle":3,"row":2}', ...saw };
}
