// Runs a module the way the nexus's Node gate does (tt-skills
// tests/node_module.py, `node_run`): a fresh `node --input-type=module -e`
// process imports the module by file URL, with no resolve hook, runs
// `prelude` (DOM-free stand-ins for globals the module touches) and an async
// `body`, and prints the body's return value as JSON. A Gad module that loads
// here loads in that gate once copied into the consumer.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** What `body`, an async function's statements, returns, with `module` (repo-relative) imported as `names`. */
export function nodeRun(module, body, { names = '* as m', prelude = '' } = {}) {
  const url = JSON.stringify(pathToFileURL(path.join(ROOT, module)).href);
  const script = `import ${names} from ${url};\n${prelude}\n`
    + `const out = await (async () => { ${body} })();\n`
    + "process.stdout.write(JSON.stringify(out) ?? 'null');\n";
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 });
  if (res.status !== 0) throw new Error(`node exited ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}
