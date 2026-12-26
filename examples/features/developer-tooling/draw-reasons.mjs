// Why did this host draw? A tracked host keeps the reason of each draw: 'connect' for the
// first draw and each connect after, 'change' when a doc it read changed, or the word
// handed to request_update. It keeps the newest REASONS_KEPT (16) of them. With diagnostics
// configured, handle.causes also names the doc and field behind each 'change'.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { track, settled, configure, REASONS_KEPT } from '../../../gad/track.mjs';

class Counter extends Doc { static kind = 'counter'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="n"></p>
    <div class="row">
      <button id="change">Change the data</button>
      <button id="resize">request_update('resize')</button>
      <button id="again">Disconnect and connect</button>
    </div>
    <p class="muted">handle.draws: <output id="draws"></output></p>
    <p class="muted">handle.reasons (<output id="kept"></output> of ${REASONS_KEPT} kept): <output id="reasons"></output></p>
    <p class="muted">The newest change in handle.causes: <output id="cause"></output></p>`;
  const store = new Store().register(Counter);
  const counter = store.local('counter', 'c', { n: 0 });

  configure({ diagnostics: true });
  const host = stage.querySelector('#n');
  const view = track(host, () => { host.textContent = counter.data.n; });

  // The handle is plain data, so the demo reads it after each draw has run.
  const show = () => {
    stage.querySelector('#draws').textContent = view.draws;
    stage.querySelector('#kept').textContent = view.reasons.length;
    stage.querySelector('#reasons').textContent = view.reasons.join(', ');
    const change = view.causes.findLast((c) => c.reason === 'change');
    stage.querySelector('#cause').textContent = change ? `draw ${change.draw}: ${change.from}.${change.field}` : 'none yet';
  };
  const then_show = (act) => async () => { act(); await settled(); show(); };
  stage.querySelector('#change').onclick = then_show(() => store.apply(counter, { patch: { n: counter.data.n + 1 } }));
  stage.querySelector('#resize').onclick = then_show(() => view.request_update('resize'));
  stage.querySelector('#again').onclick = then_show(() => { view.disconnect(); view.connect(); });
  show();
  return () => {
    view.disconnect();
    configure({ diagnostics: false });
  };
}

export async function check(stage, { click, text, until }) {
  const first = text('#reasons');
  click('#change');
  await until(() => text('#draws') === '2', 'the change drawn');
  const cause = text('#cause');
  click('#resize');
  await until(() => text('#draws') === '3', 'the requested draw');
  click('#again');
  await until(() => text('#draws') === '4', 'the draw on connect');
  const four = text('#reasons');
  for (let i = 5; i <= 20; i++) { click('#change'); await until(() => text('#draws') === String(i), `draw ${i}`); }
  const saw = { first, cause, four, n: text('#n'), kept: text('#kept'), last: text('#reasons').split(', ').at(-1) };
  return { ok: first === 'connect' && cause === 'draw 2: counter#c.doc_db' && four === 'connect, change, resize, connect' && saw.n === '17' && saw.kept === '16' && saw.last === 'change', ...saw };
}
