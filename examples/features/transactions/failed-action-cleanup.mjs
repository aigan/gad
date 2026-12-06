// A failed action leaves the doc usable. The job is cleared, the error stays on the doc marked
// as an action's error, and what the reader staged is kept, so the same save can be sent again.
import { Doc, can_act } from '../../../gad/doc.mjs';
import { Refusal } from '../../../gad/hub.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><input class="name" aria-label="Name" value="Milk" size="12"> <button class="save">Save</button>
      <label><input type="checkbox" class="fail"> The source fails the save</label></div>
    <p class="facts muted"></p>`;
  const world = make_world({
    kinds: [Item],
    docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk' } }],
    actions: { item: { rename({ name }, tx) {
      if (stage.querySelector('.fail').checked) throw new Refusal('transient', 'the disk is full');
      tx.set(this, { name });
    } } },
  });
  const { store } = world.tab('ann');
  const item = () => store.doc('item', 'i1');

  const save = stage.querySelector('.save');
  const view = track(stage.querySelector('.facts'), (host) => {
    const doc = item();
    const [data] = need(doc.data);
    save.disabled = Boolean(can_act(doc)) || doc.doc_new === undefined;
    host.textContent = `shown: ${data.name} · staged: ${doc.doc_new?.name ?? '–'} · jobs: ${Object.keys(doc.jobs).length}`
      + ` · error: ${doc.error ? `${doc.error.class}: ${doc.error.why} (from ${doc.error.from})` : '–'}`;
  });

  // Typing stages the value in doc_new. save() sends what is staged as the action's params.
  stage.querySelector('.name').oninput = (event) => item().stage({ name: event.target.value });
  save.onclick = () => item().save('rename').catch(() => {}); // the error is on the doc

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, until }) {
  await until(() => text('.facts')?.startsWith('shown: Milk'), 'the item drawn');
  type('.name', 'Oat milk');
  click('.fail');
  await until(() => !stage.querySelector('.save').disabled, 'Save enabled with a staged value');
  click('.save');
  const failed = await until(() => text('.facts').includes('error: transient') && text('.facts'), 'the failure on the doc');
  const usable = { input: stage.querySelector('.name').value, save_off: stage.querySelector('.save').disabled };
  click('.fail');
  click('.save');
  const saved = await until(() => text('.facts').startsWith('shown: Oat milk') && text('.facts'), 'the second save drawn');
  const ok = failed === 'shown: Milk · staged: Oat milk · jobs: 0 · error: transient: the disk is full (from action)'
    && usable.input === 'Oat milk' && usable.save_off === false
    && saved === 'shown: Oat milk · staged: – · jobs: 0 · error: –';
  return { ok, failed, usable, saved };
}
