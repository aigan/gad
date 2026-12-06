// detached(): a reaction that outlives the one that started it. An outer reaction starts two
// inner ones on its first run: one with the engine's plain repeat, one with detached(). When the
// outer one runs again, the engine retracts what it started before; the detached one stays.
import { world, detached } from '../../../gad/engine.mjs';

export default function demo(stage) {
  stage.innerHTML = `
    <p>outer runs: <output id="outer">0</output> · plain inner runs: <output id="plain">0</output>
      · detached inner runs: <output id="kept">0</output></p>
    <div class="row"><button id="inner">Change what the inner ones read</button>
      <button id="again">Change what the outer one reads</button>
      <button id="dispose">Dispose the detached one</button></div>`;
  const state = world.observable({ a: 0, b: 0 });
  const runs = { outer: 0, plain: 0, kept: 0 };
  let kept = null;

  const outer = detached('outer', () => {
    void state.a;
    runs.outer++;
    if (kept !== null) return;   // start the inner ones once only
    world.repeat('plain inner', () => { void state.b; runs.plain++; });
    kept = detached('detached inner', () => { void state.b; runs.kept++; });
  });

  // Reactions run synchronously with the write, so the counts are final when the write returns.
  const show = () => { for (const id of Object.keys(runs)) stage.querySelector(`#${id}`).textContent = runs[id]; };
  stage.querySelector('#again').onclick = () => { state.a++; show(); };
  stage.querySelector('#inner').onclick = () => { state.b++; show(); };
  stage.querySelector('#dispose').onclick = () => { kept.dispose(); show(); };
  show();

  return () => { kept.dispose(); outer.dispose(); };
}

export async function check(stage, { click, text }) {
  const counts = () => `${text('#outer')}/${text('#plain')}/${text('#kept')}`;
  const first = counts();
  click('#inner');
  const both = counts();
  click('#again');
  const rerun = counts();
  click('#inner');
  const after_rerun = counts();
  click('#dispose');
  click('#inner');
  const disposed = counts();
  return { ok: first === '1/1/1' && both === '1/2/2' && rerun === '2/2/2' && after_rerun === '2/2/3' && disposed === '2/2/3', first, both, rerun, after_rerun, disposed };
}
