// A staged working copy. stage() keeps the reader's own unsent values in doc_new, apart from the
// data the tab shows. Nothing leaves the tab until save() sends it; unstage() drops it.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="tabs">
      <section class="tab ann"><h4>ann</h4>
        <div class="row"><input class="name" aria-label="Name" value="Milk" size="12"> <button class="save">Save</button> <button class="discard">Discard</button></div>
        <p class="muted">doc_old (accepted): <output class="old"></output><br>doc_db (from the source): <output class="db"></output><br>doc_new (staged): <output class="new"></output></p></section>
      <section class="tab bo"><h4>bo</h4><p class="value name"></p></section>
    </div>`;
  const world = make_world({ kinds: [Item], docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk' } }] });
  const ann = world.tab('ann').store;
  const bo = world.tab('bo').store;
  const item = () => ann.doc('item', 'i1');
  const box = stage.querySelector('.ann');
  const input = box.querySelector('.name');

  const ann_view = track(box.querySelector('p'), () => {
    const doc = item();
    need(doc.data);
    const staged = doc.doc_new !== undefined;
    box.querySelector('.old').textContent = doc.doc_old?.name ?? '–';
    box.querySelector('.db').textContent = doc.doc_db.name;
    box.querySelector('.new').textContent = staged ? doc.doc_new.name : '–';
    box.querySelector('.save').disabled = box.querySelector('.discard').disabled = !staged;
  });
  const bo_view = track(stage.querySelector('.bo .name'), (host) => { host.textContent = need(bo.doc('item', 'i1').data)[0].name; });

  input.oninput = () => item().stage({ name: input.value });          // every keystroke, tab only
  box.querySelector('.save').onclick = () => item().save();            // the built-in action `set`
  box.querySelector('.discard').onclick = () => { item().unstage(); input.value = item().data.name; };

  return () => { ann_view.disconnect(); bo_view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, until, sleep }) {
  const see = () => ({ old: text('.old'), db: text('.db'), staged: text('.new'), bo: text('.bo .name'), input: stage.querySelector('.name').value });
  const is = (want) => () => JSON.stringify(see()) === JSON.stringify(want) && see();
  await until(is({ old: '–', db: 'Milk', staged: '–', bo: 'Milk', input: 'Milk' }), 'both tabs drawn');
  type('.ann .name', 'Soy milk');
  await until(() => see().staged === 'Soy milk', 'the staged value');
  await sleep(100);
  const typed = see();   // bo must still show Milk
  click('.discard');
  const dropped = await until(is({ old: '–', db: 'Milk', staged: '–', bo: 'Milk', input: 'Milk' }), 'the draft dropped');
  type('.ann .name', 'Oat milk');
  await until(() => see().staged === 'Oat milk', 'the second staged value');
  click('.save');
  const saved = await until(is({ old: 'Milk', db: 'Oat milk', staged: '–', bo: 'Oat milk', input: 'Oat milk' }), 'the save in both tabs');
  const ok = JSON.stringify(typed) === JSON.stringify({ old: '–', db: 'Milk', staged: 'Soy milk', bo: 'Milk', input: 'Soy milk' });
  return { ok, typed, dropped, saved };
}
