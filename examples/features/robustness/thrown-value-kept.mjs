// Whatever a draw throws is kept as it is. The handle's error is the thrown value itself, not a
// wrapper, and the report callback is handed the same value. A thrown null is the one value
// that cannot mark the host, because null is how the handle says "no error".
import { configure, track, settled } from '../../../gad/track.mjs';

const say = (value) => (value instanceof Error ? `Error("${value.message}")` : typeof value === 'string' ? `"${value}"` : String(value));

export default function demo(stage) {
  let reported = 'nothing yet';
  // configure() is for the whole page: the report becomes an event on the host that failed, so each demo hears only its own.
  configure({ report: (error, handle) => handle.host.dispatchEvent(new CustomEvent('gad-report', { detail: { error, handle } })) });
  stage.innerHTML = `
    <p class="value" id="line"></p>
    <p class="muted">handle.error: <output id="error"></output> · reported: <output id="reported"></output>
      · data-gad-state: "<output id="state"></output>"</p>
    <div class="row"><button id="an-error">Throw an Error</button><button id="a-string">Throw a string</button>
      <button id="undefined">Throw undefined</button><button id="null">Throw null</button><button id="mend">Draw without a throw</button></div>`;
  const throws = { 'an-error': () => new Error('no ink'), 'a-string': () => 'out of paper', undefined: () => undefined, null: () => null };
  let next = null;                                    // what the next draw throws; a plain variable, so nothing redraws on it

  const line = stage.querySelector('#line');
  line.addEventListener('gad-report', (event) => { reported = say(event.detail.error); });
  const view = track(line, () => {
    line.textContent = next ? 'a draw is throwing' : 'drawn';
    if (next) throw next();
  });
  const draw = async (make) => {
    next = make;
    reported = 'nothing';
    view.request_update('button');                    // queue a draw by hand
    await settled();
    stage.querySelector('#error').textContent = say(view.error);
    stage.querySelector('#reported').textContent = reported;
    stage.querySelector('#state').textContent = line.dataset.gadState ?? '';
  };
  for (const [id, make] of Object.entries(throws)) stage.querySelector(`#${id}`).onclick = () => draw(make);
  stage.querySelector('#mend').onclick = () => draw(null);
  return () => view.disconnect();
}

export async function check(stage, { click, text, until }) {
  const saw = {};
  for (const id of ['an-error', 'a-string', 'undefined', 'null', 'mend']) {
    stage.querySelector('#error').textContent = '';
    click(`#${id}`);
    await until(() => text('#error') !== '', `the draw after ${id}`);
    saw[id] = `${text('#error')} | ${text('#reported')} | state "${text('#state')}"`;
  }
  const ok = saw['an-error'] === 'Error("no ink") | Error("no ink") | state "error"' && saw['a-string'] === '"out of paper" | "out of paper" | state "error"'
    && saw.undefined === 'undefined | undefined | state "error"' && saw.null === 'null | null | state ""' && saw.mend === 'null | nothing | state ""';
  return { ok, ...saw };
}
