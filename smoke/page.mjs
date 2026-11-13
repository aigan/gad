// The page half of the smoke. It passes when the round trip gives [1, 2, 4] in
// the page and in a module worker, the policy is in force (it refuses
// `new Function`), and no other request or script was refused by it.
import { roundTrip } from './round-trip.mjs';

const EXPECTED = '[1,2,4]';
const violations = [];
document.addEventListener('securitypolicyviolation', (e) => {
  violations.push({ directive: e.effectiveDirective, blocked: e.blockedURI, source: e.sourceFile });
});

function inPage() {
  try {
    return { ok: true, seen: roundTrip() };
  } catch (e) {
    return { ok: false, error: String(e?.stack ?? e) };
  }
}

function inWorker() {
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./worker.mjs', import.meta.url), { type: 'module' });
    const timer = setTimeout(() => resolve({ ok: false, error: 'no answer from the worker in 5 s' }), 5000);
    worker.onmessage = (e) => { clearTimeout(timer); resolve(e.data); };
    worker.onerror = (e) => { clearTimeout(timer); resolve({ ok: false, error: e.message || 'worker failed to load' }); };
  });
}

function policyEnforced() {
  try {
    new Function('return 1');
    return false;
  } catch {
    return true;
  }
}

const result = { page: inPage(), worker: await inWorker(), csp_enforced: policyEnforced() };
await new Promise((r) => setTimeout(r, 50)); // violation reports are dispatched asynchronously
result.violations = violations.filter((v) => v.blocked !== 'eval'); // the probe's own refusal
const passed = [result.page, result.worker].every((r) => r.ok && JSON.stringify(r.seen) === EXPECTED)
  && result.csp_enforced && result.violations.length === 0;
document.getElementById('result').textContent = JSON.stringify(result, null, 2);
document.body.dataset.smoke = passed ? 'pass' : 'fail';
