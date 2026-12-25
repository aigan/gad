// A hub or a source made without an option that has no possible default throws at once. Each
// button runs the expression on its label and shows what came of it.
import { Hub, Source } from '../../../gad/hub.mjs';

const TRIES = [
  ['new Hub({})', () => new Hub({})],
  ["new Hub({ ver_base: 'H1' })", () => new Hub({ ver_base: 'H1' })],
  ["new Source({ owner: 'demo' })", () => new Source({ owner: 'demo' })],
  ["new Source({ owner: 'demo', ver_base: 'A' })", () => new Source({ owner: 'demo', ver_base: 'A' })],
];

export default function demo(stage) {
  stage.replaceChildren(...TRIES.map(([label, run], i) => {
    const row = Object.assign(document.createElement('div'), { className: 'row' });
    const button = Object.assign(document.createElement('button'), { textContent: label, id: `try${i}` });
    const out = Object.assign(document.createElement('output'), { id: `out${i}` });
    button.onclick = () => {
      // The error is thrown by the constructor, before anything connects or is served.
      try { run(); out.textContent = 'made'; out.className = ''; }
      catch (error) { out.textContent = `${error.name}: ${error.message}`; out.className = 'error'; }
    };
    row.append(button, out);
    return row;
  }));
  return () => {};
}

export async function check(stage, { click, texts }) {
  for (const i of TRIES.keys()) click(`#try${i}`);
  const saw = texts('output');
  const want = ['TypeError: a hub needs a ver_base', 'made', 'TypeError: a source needs an owner and a ver_base', 'made'];
  return { ok: saw.join('|') === want.join('|'), saw };
}
