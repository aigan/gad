// Vendors cascade.reactive's `src/` into `gad/cascade/` as `.mjs` modules.
//
// The source is a liquefy checkout: `$CASCADE_REPO`, default `/srv/proj/liquefy`.
// Each published source file (src/ without test/ and experiments/, as the
// package's own `files` list ships it) is copied byte for byte, renamed from
// `.js` to `.mjs`, and only its relative import specifiers are rewritten to
// match. Nothing else changes: an engine fix goes upstream, never here.
// `provenance.json` records the version, the commit and each upstream file's
// sha256, which `check-vendor.mjs` verifies.
//
//   node scripts/vendor-cascade.mjs            refresh gad/cascade/ from the checkout
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const VENDOR = path.join(ROOT, 'gad/cascade');
export const PACKAGE_DIR = 'cascade.reactive';
const SKIP = new Set(['test', 'experiments']);

export function cascadeRepo() {
  return path.resolve(process.env.CASCADE_REPO || '/srv/proj/liquefy');
}

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function git(repo, ...args) {
  return execFileSync('git', ['-c', `safe.directory=${repo}`, '-C', repo, ...args], { encoding: 'utf8' }).trim();
}

/** The upstream source files to vendor, as paths relative to `src/`. */
export function sourceFiles(srcDir) {
  const out = [];
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(srcDir, rel), { withFileTypes: true })) {
      const sub = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!(rel === '' && SKIP.has(entry.name))) walk(sub);
      } else if (entry.name.endsWith('.js')) {
        out.push(sub);
      }
    }
  };
  walk('');
  return out.sort();
}

const SPECIFIER = /(\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.\.?\/[^"']*?)\.js\2/g;

/** `text` with each relative `.js` import specifier pointing at `.mjs`, and how many changed. */
export function rewrite(text) {
  let count = 0;
  const out = text.replace(SPECIFIER, (all, lead, quote, spec) => {
    count++;
    return `${lead}${quote}${spec}.mjs${quote}`;
  });
  return { text: out, count };
}

const VENDORED = /(\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.\.?\/[^"']*?)\.mjs\2/g;

/** `rewrite` undone: `text` with each relative `.mjs` specifier pointing at `.js` again, and how many changed. */
export function unrewrite(text) {
  let count = 0;
  const out = text.replace(VENDORED, (all, lead, quote, spec) => {
    count++;
    return `${lead}${quote}${spec}.js${quote}`;
  });
  return { text: out, count };
}

/**
 * Writes the vendored tree into `outDir` from `pkgDir`, a cascade.reactive
 * package directory (in a checkout, or exported from `commit`); returns the
 * provenance it records.
 */
export function build({ pkgDir, outDir, commit, repository }) {
  const srcDir = path.join(pkgDir, 'src');
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  const files = {};
  const rewrites = {};
  fs.rmSync(outDir, { recursive: true, force: true });
  for (const rel of sourceFiles(srcDir)) {
    const data = fs.readFileSync(path.join(srcDir, rel), 'utf8');
    files[rel] = sha256(data);
    const { text, count } = rewrite(data);
    if (count) rewrites[rel] = count;
    const dest = path.join(outDir, rel.replace(/\.js$/, '.mjs'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text);
  }
  fs.copyFileSync(path.join(pkgDir, 'LICENSE'), path.join(outDir, 'LICENSE'));
  const provenance = {
    package: pkg.name,
    version: pkg.version,
    license: pkg.license,
    repository,
    commit,
    path: `${PACKAGE_DIR}/src`,
    build: 'scripts/vendor-cascade.mjs: copied unchanged, renamed .js to .mjs, relative import specifiers rewritten to .mjs',
    rewrites,
    files,
  };
  fs.writeFileSync(path.join(outDir, 'provenance.json'), JSON.stringify(provenance, null, 2) + '\n');
  return provenance;
}

/** Extracts `paths` of the liquefy checkout `repo` as they are at `commit` into `dir`. */
export function exportAt(repo, commit, dir, paths) {
  try {
    execFileSync('git', ['-c', `safe.directory=${repo}`, '-C', repo, 'cat-file', '-e', `${commit}^{commit}`], { stdio: 'ignore' });
  } catch {
    throw new Error(`${repo} holds no commit ${commit}; fetch it (git -C ${repo} fetch) or set $CASCADE_REPO to a liquefy checkout that does`);
  }
  fs.mkdirSync(dir, { recursive: true });
  const tar = execFileSync('git', ['-c', `safe.directory=${repo}`, '-C', repo, 'archive', '--format=tar', commit, ...paths]);
  execFileSync('tar', ['-x', '-C', dir], { input: tar });
}

/** Refuses a checkout whose cascade.reactive source has uncommitted changes. */
export function assertClean(repo) {
  const dirty = git(repo, 'status', '--porcelain', '--', `${PACKAGE_DIR}/src`, `${PACKAGE_DIR}/package.json`, `${PACKAGE_DIR}/LICENSE`);
  if (dirty) throw new Error(`${repo}: ${PACKAGE_DIR} has uncommitted changes, so no commit describes it:\n${dirty}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const repo = cascadeRepo();
  assertClean(repo);
  const p = build({
    pkgDir: path.join(repo, PACKAGE_DIR),
    outDir: VENDOR,
    commit: git(repo, 'rev-parse', 'HEAD'),
    repository: git(repo, 'remote', 'get-url', 'origin'),
  });
  console.log(`vendored ${p.package}@${p.version} (${p.commit.slice(0, 7)}): ${Object.keys(p.files).length} files into ${path.relative(ROOT, VENDOR)}/`);
  for (const [file, n] of Object.entries(p.rewrites)) console.log(`  ${file}: ${n} specifier(s) rewritten`);
}
