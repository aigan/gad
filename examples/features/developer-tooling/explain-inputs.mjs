// explain(name): the inputs of one computed value. A shelf's `full` counts its full jars, so
// it reads the shelf and every jar on it. explain lists each stored field the value read,
// and, when the value throws, the error and the path it came by.
import { Doc } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Jar extends Doc { static kind = 'jar'; }
class Shelf extends Doc {
  static kind = 'shelf';
  static computed = {
    full() {
      const jars = this.store.gather('jar', this.data?.jars ?? []);
      if (jars?.some((jar) => jar.data.grams < 0)) throw new Error('a jar weighs less than nothing');
      return jars && `${jars.filter((jar) => jar.data.grams > 0).length} of ${jars.length}`;
    },
  };
}

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="full"></p>
    <div class="row"><button id="add">The source adds a jar</button><button id="break">The source weighs a jar at -5 g</button></div>
    <p class="muted">shelf.explain('full') <button id="explain">Ask</button></p>
    <p class="muted">value or error: <output id="value">not asked</output></p>
    <p class="muted">provenance: <output id="path">not asked</output></p>
    <ul id="inputs"></ul>`;
  const world = make_world({ kinds: [Jar, Shelf], docs: [
    { kind: 'shelf', key: 's1', data: { jars: ['j1', 'j2'] } },
    { kind: 'jar', key: 'j1', data: { grams: 300 } },
    { kind: 'jar', key: 'j2', data: { grams: 0 } },
    { kind: 'jar', key: 'j3', data: { grams: 120 } },
  ] });
  const { store } = world.tab('ann');

  // The host draws the value, or its error in the value's place.
  const host = stage.querySelector('#full');
  const view = track(host, () => {
    try { host.textContent = store.doc('shelf', 's1').full ?? '…'; } catch (error) { host.textContent = `failed: ${error.message}`; }
  });

  stage.querySelector('#add').onclick = () => world.source.commit([{ kind: 'shelf', key: 's1', patch: { jars: ['j1', 'j2', 'j3'] } }]);
  stage.querySelector('#break').onclick = () => world.source.commit([{ kind: 'jar', key: 'j2', patch: { grams: -5 } }]);
  stage.querySelector('#explain').onclick = () => {
    const why = store.doc('shelf', 's1').explain('full');   // {name, value | error, provenance, inputs}
    stage.querySelector('#value').textContent = why.error ? `error: ${why.error.message}` : why.value;
    stage.querySelector('#path').textContent = why.error ? why.provenance.join(' > ') : 'none, the value did not fail';
    stage.querySelector('#inputs').replaceChildren(...why.inputs.map((input) => Object.assign(document.createElement('li'), { textContent: input })));
  };
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  await until(() => text('#full') === '1 of 2', 'the shelf drawn');
  click('#explain');
  const two = { value: text('#value'), inputs: texts('#inputs li') };
  click('#add');
  await until(() => text('#full') === '2 of 3', 'the third jar drawn');
  click('#explain');
  const three = { value: text('#value'), inputs: texts('#inputs li') };
  click('#break');
  await until(() => text('#full').startsWith('failed'), 'the failure drawn');
  click('#explain');
  const failed = { value: text('#value'), path: text('#path') };
  const ok = two.value === '1 of 2' && two.inputs.join() === 'shelf#s1.doc_db,jar#j1.doc_db,jar#j2.doc_db'
    && three.value === '2 of 3' && three.inputs.at(-1) === 'jar#j3.doc_db' && three.inputs.length === 4
    && failed.value === 'error: a jar weighs less than nothing' && failed.path === 'shelf#s1.full';
  return { ok, two, three, failed };
}
