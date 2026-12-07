// npm pack, npm publish and an install from git ship the package as a consumer
// copies it: gad/ with the engine beside it as cascade/, so gad/engine.mjs's
// ../cascade/src/cascade.js resolves inside the package in Node, in a bundler
// and from a CDN. npm skips a symbolic link, so prepack swaps the repository's
// cascade link for a copy of the package it points at, and postpack puts the
// link back. An install from git runs neither: npm clones the repository into
// its cache, installs its dependencies and runs only prepare there, so prepare
// makes the copy in such a clone and leaves a working tree's link alone.
//
//   node tools/pack-cascade.mjs copy      (npm's prepack)
//   node tools/pack-cascade.mjs link      (npm's postpack)
//   node tools/pack-cascade.mjs prepare   (npm's prepare)
//
// A pack that fails between the two leaves the copy; `link` restores the link.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CASCADE = path.join(ROOT, 'cascade');
// The link's target, as git records it.
const TARGET = 'node_modules/@liquefy/cascade.reactive';
// What the package ships of the engine: its modules, licence, and the package.json
// that makes Node load its .js files as modules.
const SHIPPED = ['src', 'LICENSE', 'package.json', 'README.md'];

function copy() {
  const source = path.join(ROOT, TARGET);
  if (!fs.existsSync(path.join(source, 'package.json'))) throw new Error(`${TARGET} is missing: run npm install first`);
  fs.rmSync(CASCADE, { recursive: true, force: true });
  for (const name of SHIPPED) fs.cpSync(path.join(source, name), path.join(CASCADE, name), { recursive: true });
}

function link() {
  fs.rmSync(CASCADE, { recursive: true, force: true });
  fs.symlinkSync(TARGET, CASCADE);
}

// npm's clone for an install from git lies under its cache; a working tree does not.
function prepare() {
  const cache = process.env.npm_config_cache;
  if (cache && ROOT.startsWith(path.resolve(cache) + path.sep)) copy();
}

const modes = { copy, link, prepare };
const mode = modes[process.argv[2]];
if (!mode) {
  console.error('usage: node tools/pack-cascade.mjs copy|link');
  process.exit(2);
}
mode();
