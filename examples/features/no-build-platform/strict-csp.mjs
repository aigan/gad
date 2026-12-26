// Gad under a strict Content-Security-Policy. The server of these pages (tools/serve.mjs) sends
// a policy that allows script from its own origin only. This demo first proves the policy is
// in force, by trying the two things it forbids, then runs one round trip of a doc in the page
// and the same one in a module worker (strict-csp-worker.mjs).
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { world } from '../../../gad/engine.mjs';

class Counter extends Doc { static kind = 'counter'; }

/** What a reader of one doc saw across two changes: [1, 2, 3] when the library works. */
export function round_trip() {
  const store = new Store().register(Counter);
  const counter = store.local('counter', 'c1', { n: 1 });
  const seen = [];
  const reader = world.repeat(() => seen.push(counter.data.n));
  store.apply(counter, { patch: { n: 2 } });
  store.apply(counter, { patch: { n: 3 } });
  reader.dispose();
  return seen;
}

// Code made from a string: the policy refuses it, and `new Function` throws.
function eval_refused() {
  try { new Function('return 1'); return false; } catch { return true; }
}

// A script element with its code inline: the policy leaves it unrun.
function inline_refused() {
  const script = document.createElement('script');
  script.textContent = 'document.documentElement.dataset.inlineRan = "yes"';
  document.head.append(script);
  script.remove();
  const ran = document.documentElement.dataset.inlineRan === 'yes';
  delete document.documentElement.dataset.inlineRan;
  return !ran;
}

export default function demo(stage) {
  stage.innerHTML = `
    <p>code from a string: <output id="eval"></output></p>
    <p>inline script: <output id="inline"></output></p>
    <p class="muted" id="policy"></p>
    <p>round trip in the page: <output class="value" id="page"></output></p>
    <p>round trip in a module worker: <output class="value" id="worker">waiting</output></p>`;
  const $ = (id) => stage.querySelector(`#${id}`);
  const strict = [eval_refused(), inline_refused()];
  $('eval').textContent = strict[0] ? 'refused' : 'allowed';
  $('inline').textContent = strict[1] ? 'refused' : 'allowed';
  $('policy').textContent = strict.every(Boolean) ? 'The policy is in force.'
    : 'This server sends no such policy. Serve the repository with `npm run serve` to see it refuse both.';

  $('page').textContent = JSON.stringify(round_trip());

  // The worker imports this module, and through it gad/, under the same policy.
  const worker = new Worker(new URL('./strict-csp-worker.mjs', import.meta.url), { type: 'module' });
  worker.onmessage = (event) => { $('worker').textContent = JSON.stringify(event.data); };
  worker.onerror = (event) => { $('worker').textContent = `failed: ${event.message || 'the worker did not load'}`; };
  return () => worker.terminate();
}

export async function check(stage, { text, until }) {
  await until(() => text('#worker') !== 'waiting', 'the worker to answer');
  const saw = { eval: text('#eval'), inline: text('#inline'), page: text('#page'), worker: text('#worker') };
  return { ok: saw.eval === 'refused' && saw.inline === 'refused' && saw.page === '[1,2,3]' && saw.worker === '[1,2,3]', ...saw };
}
