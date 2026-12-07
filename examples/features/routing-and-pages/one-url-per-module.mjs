// One URL per module. This demo reads the gad modules this page was served, starting from the
// ones a page imports, follows every import and export specifier, and counts the ones that are
// not relative or that lead out of the gad/ folder and the engine's reactive/ folder beside it.
const ROOT = new URL('../../../', import.meta.url);
const GAD = new URL('gad/', ROOT);
const INSIDE = [GAD.href, new URL('reactive/', ROOT).href];
const START = ['track.mjs', 'link.mjs', 'request.mjs', 'cache.mjs', 'session.mjs', 'devtools.mjs', 'hub.mjs', 'hub-session.mjs'];
// A specifier is the quoted path after `from`, or after a bare `import`, on a line that starts with import or export.
const SPECIFIER = /^[ \t]*(?:import|export)\b[^'";]*?\bfrom\s*["']([^"'\n]+)["']|^[ \t]*import\s*["']([^"'\n]+)["']/gm;

export default async function demo(stage) {
  stage.innerHTML = `
    <p class="muted">folder: <output id="folder"></output></p>
    <p>modules read: <output class="value" id="modules">0</output> · specifiers: <output class="value" id="specifiers">0</output></p>
    <p>not relative: <output class="value" id="bare">…</output> · leaving gad/ and reactive/: <output class="value" id="outside">…</output></p>
    <ul id="list"></ul>`;
  const $ = (id) => stage.querySelector(`#${id}`);
  $('folder').textContent = GAD.pathname;
  const seen = new Map(); // module URL → how many specifiers name it
  const queue = START.map((name) => new URL(name, GAD).href);
  let specifiers = 0;
  let bare = 0;
  let outside = 0;
  for (const url of queue) seen.set(url, 0);
  while (queue.length) {
    const url = queue.shift();
    const text = await (await fetch(url)).text();
    for (const [, from, alone] of text.matchAll(SPECIFIER)) {
      const spec = from ?? alone;
      specifiers += 1;
      if (!spec.startsWith('./') && !spec.startsWith('../')) { bare += 1; continue; }
      // The browser resolves a relative specifier against the importing module's own URL.
      const target = new URL(spec, url).href;
      if (!INSIDE.some((dir) => target.startsWith(dir))) { outside += 1; continue; }
      if (!seen.has(target)) queue.push(target);
      seen.set(target, (seen.get(target) ?? 0) + 1);
    }
  }
  $('modules').textContent = seen.size;
  $('specifiers').textContent = specifiers;
  $('bare').textContent = bare;
  $('outside').textContent = outside;
  $('list').replaceChildren(...[...seen].sort().map(([url, n]) => Object.assign(document.createElement('li'),
    { textContent: `${url.slice(ROOT.href.length)}: named by ${n} import${n === 1 ? '' : 's'}, one URL` })));
}

export async function check(stage, { text, texts, until }) {
  await until(() => text('#bare') !== '…', 'the modules read');
  const saw = { modules: Number(text('#modules')), specifiers: Number(text('#specifiers')), bare: text('#bare'), outside: text('#outside') };
  const names = texts('#list li').map((line) => line.split(':')[0]);
  const ok = saw.bare === '0' && saw.outside === '0' && saw.modules >= 10 && saw.specifiers >= saw.modules
    && names.includes('gad/engine.mjs') && names.includes('reactive/src/cascade.js') && new Set(names).size === names.length;
  return { ok, ...saw, names };
}
