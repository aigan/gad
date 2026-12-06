// The engine under gad/cascade/ is a copy, and gad/cascade/provenance.json says of what: the
// package, its version, the commit, and the sha256 of every upstream file. This demo does in
// the browser what `npm run check:export` does in Node: it hashes the files the page is
// running and compares them with that record.
const CASCADE = new URL('../../../gad/cascade/', import.meta.url);

// The copy changes one thing: a relative import of "x.js" names "x.mjs". Put that back.
const unrewrite = (text) => {
  let count = 0;
  const out = text.replace(/(\bfrom\s*["']\.\.?\/[^"']*?)\.mjs(["'])/g, (all, lead, quote) => { count += 1; return `${lead}.js${quote}`; });
  return { text: out, count };
};

async function sha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export default function demo(stage) {
  stage.innerHTML = `
    <p>package: <output id="package">…</output></p>
    <p class="muted">commit: <output id="commit"></output></p>
    <div class="row"><button id="verify">Check the copy</button><button id="damage">Check a copy with one character changed</button></div>
    <ul id="files"></ul>
    <p>files that match the record: <output class="value" id="verdict">not checked</output></p>`;
  const $ = (id) => stage.querySelector(`#${id}`);
  const record = fetch(new URL('provenance.json', CASCADE)).then((res) => res.json());
  record.then((p) => { $('package').textContent = `${p.package} ${p.version} (${p.license})`; $('commit').textContent = p.commit; });

  // `damage` changes one character of the first file before hashing, as a hand edit would.
  const verify = async (damage) => {
    if (!globalThis.crypto?.subtle) { $('verdict').textContent = 'this page cannot hash: it needs https or localhost'; return; }
    const p = await record;
    const rows = [];
    for (const [upstream, want] of Object.entries(p.files)) {
      const served = await (await fetch(new URL(upstream.replace(/\.js$/, '.mjs'), CASCADE))).text();
      const { text, count } = unrewrite(served);
      const got = await sha256(damage && !rows.length ? text.replace('e', 'E') : text);
      const same = got === want && count === (p.rewrites[upstream] ?? 0);
      rows.push(Object.assign(document.createElement('li'), { textContent: `${upstream}: ${same ? 'matches' : 'differs'}`, className: same ? '' : 'error' }));
    }
    $('files').replaceChildren(...rows);
    $('verdict').textContent = `${rows.filter((row) => !row.className).length} of ${rows.length}`;
  };
  $('verify').onclick = () => verify(false);
  $('damage').onclick = () => verify(true);
}

export async function check(stage, { click, text, texts, until }) {
  await until(() => text('#commit'), 'the provenance read');
  const record = { package: text('#package'), commit: text('#commit') };
  click('#verify');
  await until(() => text('#verdict') !== 'not checked', 'the copy checked');
  const whole = { verdict: text('#verdict'), files: texts('#files li') };
  click('#damage');
  await until(() => text('#verdict') !== whole.verdict, 'the damaged copy checked');
  const damaged = { verdict: text('#verdict'), files: texts('#files li') };
  const ok = record.package.startsWith('@liquefy/cascade.reactive ') && /^[0-9a-f]{40}$/.test(record.commit)
    && whole.verdict === '5 of 5' && whole.files.every((line) => line.endsWith(': matches'))
    && damaged.verdict === '4 of 5' && damaged.files[0] === 'cascade.js: differs';
  return { ok, record, whole, damaged };
}
