// The engine is an npm dependency: `npm install` puts @liquefy/cascade.reactive in node_modules/,
// and the repository's cascade link puts that package beside gad/, where gad/engine.mjs imports
// it as ../cascade/src/cascade.js. This demo reads the package the page was served and the
// package-lock.json entry that pins it, and lists the engine modules the browser fetched.
const ROOT = new URL('../../../', import.meta.url);
const ENGINE = '@liquefy/cascade.reactive';

const json = async (file) => (await fetch(new URL(file, ROOT))).json();

export default function demo(stage) {
  stage.innerHTML = `
    <p>served as cascade/: <output id="package">…</output></p>
    <p class="muted">engine modules this page fetched: <output id="modules"></output></p>
    <div class="row"><button id="compare">Compare with package-lock.json</button></div>
    <p class="muted">the lock pins: <output id="pinned">not read</output></p>
    <p class="muted">integrity: <output id="integrity"></output></p>
    <p>verdict: <output class="value" id="verdict">not compared</output></p>`;
  const $ = (id) => stage.querySelector(`#${id}`);
  const served = json('cascade/package.json');
  served.then((p) => { $('package').textContent = `${p.name} ${p.version} (${p.license})`; });

  // The modules the browser fetched from cascade/ for this page, by path: gad/engine.mjs loaded them.
  const base = new URL('cascade/', ROOT).href;
  const fetched = performance.getEntriesByType('resource').map((entry) => entry.name).filter((url) => url.startsWith(base) && url.endsWith('.js'));
  $('modules').textContent = [...new Set(fetched)].map((url) => `cascade/${url.slice(base.length)}`).sort().join(', ');

  $('compare').onclick = async () => {
    const [p, lock] = await Promise.all([served, json('package-lock.json')]);
    const entry = lock.packages?.[`node_modules/${ENGINE}`];
    $('pinned').textContent = entry ? `${ENGINE} ${entry.version}` : 'nothing';
    $('integrity').textContent = entry?.integrity ?? '';
    $('verdict').textContent = p.name === ENGINE && p.version === entry?.version ? 'the page runs the version the lock pins' : 'differs from the lock';
  };
}

export async function check(stage, { click, text, until }) {
  await until(() => text('#package') !== '…', 'the package read');
  const served = { package: text('#package'), modules: text('#modules').split(', ') };
  click('#compare');
  await until(() => text('#verdict') !== 'not compared', 'the lock compared');
  const lock = { pinned: text('#pinned'), integrity: text('#integrity'), verdict: text('#verdict') };
  const ok = served.package.startsWith(`${ENGINE} `) && served.package.endsWith('(ISC)')
    && served.modules.includes('cascade/src/cascade.js')
    && served.package.startsWith(lock.pinned + ' ') && lock.integrity.startsWith('sha512-')
    && lock.verdict === 'the page runs the version the lock pins';
  return { ok, ...served, ...lock };
}
