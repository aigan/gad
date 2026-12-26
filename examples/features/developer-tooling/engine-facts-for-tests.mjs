// Two questions a test can ask the engine. observed_by(recorder): what does this host's
// draw depend on? reads_of(fn): what did this function read? Neither leaves anything
// observing, so asking changes nothing.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { observed_by, reads_of, world } from '../../../gad/engine.mjs';
import { track } from '../../../gad/track.mjs';

class Pebble extends Doc { static kind = 'pebble'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="grey"></p>
    <div class="row"><button id="ask">Ask the engine</button></div>
    <p class="muted">the draw observes: <output id="observed">not asked</output></p>
    <p class="muted">a function that adds both weights read: <output id="reads">not asked</output>, and returned <output id="sum">not asked</output></p>
    <p class="muted">something observes the red pebble afterwards: <output id="left">not asked</output></p>`;
  const store = new Store().register(Pebble);
  const grey = store.local('pebble', 'grey', { grams: 40 });
  const red = store.local('pebble', 'red', { grams: 15 });

  // The draw reads the grey pebble only.
  const host = stage.querySelector('#grey');
  const view = track(host, () => { host.textContent = `grey: ${grey.data.grams} g`; });

  stage.querySelector('#ask').onclick = () => {
    const docs = observed_by(view.recorder).filter((o) => o instanceof Doc);
    stage.querySelector('#observed').textContent = docs.map((doc) => doc.id).join(', ');
    const { value, reads } = reads_of(() => grey.data.grams + red.data.grams);
    stage.querySelector('#reads').textContent = reads.filter((r) => r.stored).map((r) => `${r.object.id}.${r.key}`).join(', ');
    stage.querySelector('#sum').textContent = value;
    stage.querySelector('#left').textContent = world.hasObservers(red, 'doc_db');
  };
  return () => view.disconnect();
}

export async function check(stage, { click, text }) {
  click('#ask');
  const saw = { observed: text('#observed'), reads: text('#reads'), sum: text('#sum'), left: text('#left') };
  return { ok: saw.observed === 'pebble#grey' && saw.reads === 'pebble#grey.doc_db, pebble#red.doc_db' && saw.sum === '55' && saw.left === 'false', ...saw };
}
