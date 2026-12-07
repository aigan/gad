// No build step: the browser runs the files of gad/ and of the engine beside it in reactive/
// themselves, fetched one by one. This demo imports nothing. It asks the browser what it fetched
// for this page, and reads one module back as text to show that it arrives as it was written,
// comments and all.
const ROOT = new URL('../../../', import.meta.url).href;
const GAD = `${ROOT}gad/`;
const REACTIVE = `${ROOT}reactive/`;

export default function demo(stage) {
  stage.innerHTML = `
    <p>script elements in this page: <output id="scripts"></output></p>
    <p>modules fetched from gad/ and reactive/: <output class="value" id="count"></output></p>
    <ul id="files"></ul>
    <p class="muted">scripts fetched from another origin: <output id="foreign"></output></p>
    <div class="row"><button id="read">Read gad/track.mjs as served</button></div>
    <p class="muted">its lines: <output id="lines">not read</output></p>
    <pre id="first"></pre>`;
  const $ = (id) => stage.querySelector(`#${id}`);

  // The page's own markup: one script element, and it is a module.
  $('scripts').textContent = [...document.scripts].map((s) => `${s.type} ${s.getAttribute('src')}`).join(', ');

  // Everything the browser fetched so far, by address. A bundle would be one file here.
  const fetched = performance.getEntriesByType('resource').map((entry) => entry.name);
  const ours = (url) => (url.startsWith(GAD) && url.endsWith('.mjs')) || (url.startsWith(REACTIVE) && url.endsWith('.js'));
  const modules = [...new Set(fetched.filter(ours))].sort();
  $('count').textContent = modules.length;
  $('files').append(...modules.map((url) => Object.assign(document.createElement('li'), { textContent: url.slice(ROOT.length) })));
  $('foreign').textContent = fetched.filter((url) => /\.m?js$/.test(url) && !url.startsWith(location.origin)).length;

  // One of them, as text: the same lines an editor shows.
  $('read').onclick = async () => {
    const text = await (await fetch(`${GAD}track.mjs`)).text();
    $('lines').textContent = text.split('\n').length - 1;
    $('first').textContent = text.split('\n').slice(0, 2).join('\n');
  };
}

export async function check(stage, { click, text, texts, until }) {
  const files = texts('#files li');
  const saw = { scripts: text('#scripts'), count: text('#count'), files, foreign: text('#foreign') };
  click('#read');
  await until(() => text('#lines') !== 'not read', 'the module read');
  saw.lines = Number(text('#lines'));
  saw.first = text('#first');
  const ok = saw.scripts === 'module ../lib/page.mjs' && Number(saw.count) === files.length
    && ['gad/track.mjs', 'gad/doc.mjs', 'gad/engine.mjs', 'reactive/src/cascade.js'].every((file) => files.includes(file))
    && saw.foreign === '0' && saw.lines > 100 && saw.first.startsWith('// Drawing:');
  return { ok, ...saw };
}
