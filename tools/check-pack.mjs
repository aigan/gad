// The pack check: the tarball `npm pack` makes from this working tree works
// once installed, and packing leaves the repository's reactive link in place.
//
//   node tools/check-pack.mjs      needs `npm install`
//
// 1. The tarball holds gad/, protocol/, the licence, and the engine beside gad/
//    as reactive/ with its own licence and package.json; no __pycache__.
// 2. Every gad/*.mjs and protocol/replay.mjs loads from the unpacked package by
//    file URL, and a reactive round trip on engine.mjs gives the expected values.
// 3. A project with the package in node_modules/ imports every gad/*.mjs by its
//    package name, `@aigan/gad/<module>.mjs`, as a bundler or an import map does.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkImports, ROOT } from './check-export.mjs';

const { name } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const REQUIRED = ['package.json', 'LICENSE', 'README.md', 'gad/engine.mjs', 'gad/README.md', 'protocol/wire.md',
  'protocol/source.py', 'reactive/src/cascade.js', 'reactive/LICENSE', 'reactive/package.json'];

/** Problems with the packed file list. */
function checkContents(files) {
  const problems = REQUIRED.filter((f) => !files.includes(f)).map((f) => `the tarball lacks ${f}`);
  for (const f of files.filter((f) => f.includes('__pycache__'))) problems.push(`the tarball holds ${f}`);
  return problems;
}

/** Problems importing each gad module by package name from a project that installed the package. */
function checkByName(project, modules) {
  const specs = [...modules.map((m) => `${name}/${m}`), `${name}/protocol/replay.mjs`];
  const script = `const problems = [];
for (const spec of ${JSON.stringify(specs)}) {
  try { await import(spec); } catch (e) { problems.push(spec + ': ' + String(e.message).split('\\n')[0]); }
}
process.stdout.write(JSON.stringify(problems));
`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000, cwd: project });
  if (res.status !== 0) return [`node exited ${res.status} importing by name: ${res.stderr.trim().split('\n')[0]}`];
  return JSON.parse(res.stdout);
}

export function checkPack() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gad-pack-'));
  try {
    const [packed] = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', tmp], { cwd: ROOT, encoding: 'utf8' }));
    const problems = checkContents(packed.files.map((f) => f.path));
    if (!fs.lstatSync(path.join(ROOT, 'reactive')).isSymbolicLink()) problems.push('packing left reactive/ a copy, not the link: run node tools/pack-reactive.mjs link');

    const project = path.join(tmp, 'project');
    const installed = path.join(project, 'node_modules', ...name.split('/'));
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    execFileSync('tar', ['-xzf', path.join(tmp, packed.filename), '-C', tmp]);
    fs.renameSync(path.join(tmp, 'package'), installed);

    problems.push(...checkImports(installed));
    const modules = fs.readdirSync(path.join(installed, 'gad')).filter((f) => f.endsWith('.mjs')).sort();
    problems.push(...checkByName(project, modules));
    return { filename: packed.filename, files: packed.files.length, problems };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const { filename, files, problems } = checkPack();
if (problems.length) {
  console.error(`${filename}: ${problems.length} problem(s)\n${problems.map((p) => `  ${p}`).join('\n')}`);
  process.exit(1);
}
console.log(`${filename}: ${files} files; loads unpacked and by package name`);
