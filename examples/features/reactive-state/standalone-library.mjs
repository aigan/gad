// A library you copy. This demo imports one file of gad/, the engine, and it reacts on its own.
// Then it reads the source of gad/track.mjs as the browser did and follows every import, to show
// which files a page that draws needs and that none of them is outside gad/.
import { world, detached } from '../../../gad/engine.mjs';

const GAD = new URL('../../../gad/', import.meta.url);
const IMPORT = /^(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/gm;

// Every file `file` loads, itself included, and every import that is not a relative path.
async function graph(file, seen = new Map(), outside = []) {
  if (seen.has(file)) return { seen, outside };
  seen.set(file, true);
  const source = await (await fetch(new URL(file, GAD))).text();
  for (const [, path] of source.matchAll(IMPORT)) {
    if (!path.startsWith('./')) outside.push(`${file}: ${path}`);
    else await graph(new URL(path, new URL(file, GAD)).href.slice(GAD.href.length), seen, outside);
  }
  return { seen, outside };
}

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="count"></p>
    <div class="row"><button id="add-one">Add one</button><button id="walk">Follow the imports of track.mjs</button></div>
    <p>files: <output id="files">not followed yet</output></p>
    <p>imports from outside gad/: <output id="outside"></output></p>`;
  // The engine alone: an observable object and a reaction that reads it.
  const counter = world.observable({ n: 0 });
  const reaction = detached('show the count', () => { stage.querySelector('#count').textContent = `n = ${counter.n}`; });
  stage.querySelector('#add-one').onclick = () => { counter.n++; };

  stage.querySelector('#walk').onclick = async () => {
    const { seen, outside } = await graph('track.mjs');
    stage.querySelector('#files').textContent = [...seen.keys()].join(', ');
    stage.querySelector('#outside').textContent = outside.length;
  };

  return () => reaction.dispose();
}

export async function check(stage, { click, text, until }) {
  const first = text('#count');
  click('#add-one');
  const added = text('#count');
  click('#walk');
  await until(() => text('#outside') !== '', 'the imports followed');
  const files = text('#files').split(', ');
  // What engine.mjs loads, followed the same way: itself and cascade/, so the count above ran on those alone.
  const engine = [...(await graph('engine.mjs')).seen.keys()];
  const ok = first === 'n = 0' && added === 'n = 1' && text('#outside') === '0'
    && engine.includes('engine.mjs') && engine.every((file) => file === 'engine.mjs' || file.startsWith('cascade/'))
    && ['track.mjs', 'engine.mjs', 'doc.mjs', 'cascade/cascade.mjs'].every((file) => files.includes(file));
  return { ok, first, added, files, engine, outside: text('#outside') };
}
