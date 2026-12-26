// A library you copy. This demo imports one file of gad/, the engine, and it reacts on its own.
// Then it reads the source of gad/track.mjs as the browser did and follows every import, to show
// which files a page that draws needs and that none of them is outside gad/ and the engine
// beside it in reactive/.
import { world, detached } from '../../../gad/engine.mjs';

const ROOT = new URL('../../../', import.meta.url);
const INSIDE = [new URL('gad/', ROOT).href, new URL('reactive/', ROOT).href];
const IMPORT = /^(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/gm;

// Every file `file` (a path from the repository root) loads, itself included, and every import
// that is not a relative path or that leads out of gad/ and reactive/.
async function graph(file, seen = new Map(), outside = []) {
  if (seen.has(file)) return { seen, outside };
  seen.set(file, true);
  const url = new URL(file, ROOT);
  const source = await (await fetch(url)).text();
  for (const [, path] of source.matchAll(IMPORT)) {
    const target = new URL(path, url).href;
    const relative = path.startsWith('./') || path.startsWith('../');
    if (!relative || !INSIDE.some((dir) => target.startsWith(dir))) outside.push(`${file}: ${path}`);
    else await graph(target.slice(ROOT.href.length), seen, outside);
  }
  return { seen, outside };
}

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="count"></p>
    <div class="row"><button id="add-one">Add one</button><button id="walk">Follow the imports of track.mjs</button></div>
    <p>files: <output id="files">not followed yet</output></p>
    <p>imports from outside gad/ and reactive/: <output id="outside"></output></p>`;
  // The engine alone: an observable object and a reaction that reads it.
  const counter = world.observable({ n: 0 });
  const reaction = detached('show the count', () => { stage.querySelector('#count').textContent = `n = ${counter.n}`; });
  stage.querySelector('#add-one').onclick = () => { counter.n++; };

  stage.querySelector('#walk').onclick = async () => {
    const { seen, outside } = await graph('gad/track.mjs');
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
  // What engine.mjs loads, followed the same way: itself and reactive/, so the count above ran on those alone.
  const engine = [...(await graph('gad/engine.mjs')).seen.keys()];
  const ok = first === 'n = 0' && added === 'n = 1' && text('#outside') === '0'
    && engine.includes('gad/engine.mjs') && engine.every((file) => file === 'gad/engine.mjs' || file.startsWith('reactive/'))
    && ['gad/track.mjs', 'gad/engine.mjs', 'gad/doc.mjs', 'gad/store.mjs', 'reactive/src/cascade.js'].every((file) => files.includes(file));
  return { ok, first, added, files, engine, outside: text('#outside') };
}
