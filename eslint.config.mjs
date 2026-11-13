// ESLint flat config (ESLint 9+), with no imports so gux needs no npm
// dependency for it: the rules that catch real mistakes are named here rather
// than taken from @eslint/js. gad/cascade/ is upstream's code, vendored
// unchanged, and is not linted here; docs/ holds lab material.
const node = Object.fromEntries(['process', 'console', 'URL', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'structuredClone', 'globalThis']
  .map((name) => [name, 'readonly']));
const browser = Object.fromEntries(['document', 'window', 'Worker', 'postMessage', 'self', 'console', 'URL', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'globalThis']
  .map((name) => [name, 'readonly']));

export default [
  { ignores: ['gad/cascade/', 'docs/', 'node_modules/'] },
  {
    files: ['**/*.mjs'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: node },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
      'no-redeclare': 'error',
      'no-dupe-keys': 'error',
      'no-dupe-args': 'error',
      'no-dupe-else-if': 'error',
      'no-duplicate-case': 'error',
      'no-unreachable': 'error',
      'no-self-assign': 'error',
      'no-const-assign': 'error',
      'no-import-assign': 'error',
      'no-unsafe-finally': 'error',
      'no-cond-assign': 'error',
      'use-isnan': 'error',
      'valid-typeof': 'error',
      'no-fallthrough': 'error',
    },
  },
  { files: ['smoke/**', 'gad/**'], languageOptions: { globals: browser } },
];
