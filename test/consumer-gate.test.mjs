// gad/ is the unit a consumer copies, with reactive/ beside it. These check what
// makes a copy work: it loads as a module in plain Node, and
// nothing inside it reaches outside it but the one import of the engine.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ROOT, nodeRun } from './support/node-run.mjs';

const GAD = path.join(ROOT, 'gad');
// The one import that leaves gad/: engine.mjs takes the engine from reactive/ beside it.
const ENGINE = { file: 'gad/engine.mjs', spec: '../reactive/src/cascade.js' };
// `import … from`, `export … from` (across lines), a bare `import '…'`, and import().
const SPECIFIER = /^[ \t]*(?:import|export)\b[^'";]*?\bfrom\s*(["'])([^"'\n]+)\1|^[ \t]*import\s*(["'])([^"'\n]+)\3|\bimport\(\s*(["'])([^"'\n]+)\5\s*\)/gm;

function modules(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? modules(p) : e.name.endsWith('.mjs') ? [p] : [];
  });
}

describe('gad/ as a consumer copies it', () => {
  it('loads engine.mjs in a fresh node by file URL with no resolve hook, and reacts', () => {
    const out = nodeRun('gad/engine.mjs', `
      const o = m.world.observable({ n: 1 });
      const seen = [];
      m.world.repeat(() => seen.push(o.n));
      m.world.transaction(() => { o.n = 2; o.n = 3; });
      return seen;`);
    assert.deepEqual(out, [1, 3]);
  });

  it('loads doc.mjs and store.mjs the same way and derives a computed value from applied data', () => {
    const out = nodeRun('gad/doc.mjs', `
      class Session extends m.Doc { static kind = 'session'; static computed = { label() { return this.data?.title; } }; }
      const { Store } = await import(new URL('./store.mjs', ${JSON.stringify(new URL('../gad/doc.mjs', import.meta.url).href)}));
      const store = new Store().register(Session);
      const doc = store.doc('session', 'r:1');
      const seen = [];
      const e = await import(new URL('./engine.mjs', ${JSON.stringify(new URL('../gad/doc.mjs', import.meta.url).href)}));
      e.world.repeat(() => seen.push(doc.label));
      store.apply(doc, { data: { title: 'T' } });
      return [seen, doc.state];`);
    assert.deepEqual(out, [[null, 'T'], 'normal'], 'JSON carries the first, undefined, read as null');
  });

  it('has every module listed in the isomorphic imports demo, which a browser cannot derive', () => {
    const demo = fs.readFileSync(path.join(ROOT, 'examples/features/no-build-platform/isomorphic-imports.mjs'), 'utf8');
    const list = demo.match(/^const MODULES = \[([^\]]*)\]/m)[1];
    const listed = [...list.matchAll(/'([^']+)'/g)].map((match) => `${match[1]}.mjs`);
    assert.deepEqual(listed.sort(), modules(GAD).map((file) => path.relative(GAD, file)).sort());
  });

  it('imports only relative paths that stay inside gad/, but for the engine beside it', () => {
    const problems = [];
    let found = 0;
    let engine = false;
    for (const file of modules(GAD)) {
      for (const match of fs.readFileSync(file, 'utf8').matchAll(SPECIFIER)) {
        const spec = match[2] ?? match[4] ?? match[6];
        found++;
        const rel = path.relative(ROOT, file);
        if (rel === ENGINE.file && spec === ENGINE.spec) engine = true;
        const target = path.resolve(path.dirname(file), spec);
        if (!spec.startsWith('./') && !spec.startsWith('../')) problems.push(`${rel}: ${spec} is not relative`);
        else if (!target.startsWith(GAD + path.sep) && !(rel === ENGINE.file && spec === ENGINE.spec)) problems.push(`${rel}: ${spec} leaves gad/`);
        else if (!fs.existsSync(target)) problems.push(`${rel}: ${spec} does not exist`);
      }
    }
    assert.deepEqual(problems, []);
    assert.ok(found > 1 && engine, `the scan saw ${found} specifiers, and engine.mjs's import of the engine ${engine ? 'among them' : 'not'}`);
  });
});
