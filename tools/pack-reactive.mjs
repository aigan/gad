// npm pack, npm publish and an install from git ship the package as a consumer
// copies it: gad/ with the engine beside it as reactive/, so gad/engine.mjs's
// ../reactive/src/cascade.js resolves inside the package in Node, in a bundler
// and from a CDN. npm skips a symbolic link, so prepack swaps the repository's
// reactive link for a copy of the package it points at, and postpack puts the
// link back. An install from git runs neither: npm clones the repository into
// its cache, installs its dependencies and runs only prepare there, so prepare
// makes the copy in such a clone and leaves a working tree's link alone.
//
//   node tools/pack-reactive.mjs copy      (npm's prepack)
//   node tools/pack-reactive.mjs link      (npm's postpack)
//   node tools/pack-reactive.mjs prepare   (npm's prepare)
//
// A pack that fails between the two leaves the copy; `link` restores the link.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REACTIVE = path.join(ROOT, 'reactive');
// The link's target, as git records it.
const TARGET = 'node_modules/@liquefy/reactive';
// What the package ships of the engine: its modules, licence, and the package.json
// that makes Node load its .js files as modules.
const SHIPPED = ['src', 'LICENSE', 'package.json', 'README.md'];

function copy() {
  const source = path.join(ROOT, TARGET);
  if (!fs.existsSync(path.join(source, 'package.json'))) throw new Error(`${TARGET} is missing: run npm install first`);
  fs.rmSync(REACTIVE, { recursive: true, force: true });
  for (const name of SHIPPED) fs.cpSync(path.join(source, name), path.join(REACTIVE, name), { recursive: true });
}

function link() {
  fs.rmSync(REACTIVE, { recursive: true, force: true });
  fs.symlinkSync(TARGET, REACTIVE);
}

// npm's clone for an install from git lies under its cache; a working tree does not.
function prepare() {
  const cache = process.env.npm_config_cache;
  if (cache && ROOT.startsWith(path.resolve(cache) + path.sep)) copy();
}

const modes = { copy, link, prepare };
const mode = modes[process.argv[2]];
if (!mode) {
  console.error('usage: node tools/pack-reactive.mjs copy|link');
  process.exit(2);
}
mode();
