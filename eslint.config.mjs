// ESLint flat config (ESLint 9+), with no imports so gad needs no npm
// dependency for it: the rules that catch real mistakes are named here rather
// than taken from @eslint/js. reactive/ is the engine's npm package, upstream's
// code, and is not linted here; docs/ holds lab material.
const node = Object.fromEntries(['AbortController', 'DOMException', 'process', 'console', 'URL', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'TextEncoder', 'TextDecoder', 'btoa', 'atob', 'Buffer', 'WebSocket', 'fetch', 'queueMicrotask', 'structuredClone', 'globalThis', 'AbortSignal', 'performance', 'setImmediate', 'Event', 'EventTarget']
  .map((name) => [name, 'readonly']));
const browser = Object.fromEntries(['AbortController', 'document', 'window', 'Worker', 'HTMLElement', 'customElements', 'postMessage', 'self', 'console', 'URL', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'TextEncoder', 'TextDecoder', 'btoa', 'atob', 'WebSocket', 'fetch', 'location', 'queueMicrotask', 'globalThis',
  'indexedDB', 'sessionStorage', 'URLSearchParams', 'performance', 'EventSource', 'requestAnimationFrame',
  'Event', 'CustomEvent', 'MutationObserver', 'CSSStyleSheet',
  'PointerEvent', 'KeyboardEvent', 'FormData', 'getComputedStyle', 'cancelAnimationFrame', 'navigator']
  .map((name) => [name, 'readonly']));

export default [
  { ignores: ['reactive/', 'docs/', 'node_modules/'] },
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
  { files: ['smoke/**', 'gad/**', 'examples/**', 'guide/**'], languageOptions: { globals: browser } },
];
