// Development mode. With configure({development: true}) a draw that writes to a doc throws,
// and the message names the doc and the first field the write reached. With it off the same write goes through
// unnoticed. This page keeps it on; the checkbox turns it off for as long as the demo runs.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { configure, track, settled } from '../../../gad/track.mjs';

class Tally extends Doc { static kind = 'tally'; }

export default function demo(stage) {
  // configure() is for the whole page: the report becomes an event on the host that failed, so each demo hears only its own.
  configure({ development: true, report: (error, handle) => handle.host.dispatchEvent(new CustomEvent('gad-report', { detail: { error, handle } })) });
  stage.innerHTML = `
    <label class="row"><input type="checkbox" id="development" checked> development mode</label>
    <p class="value" id="line"></p>
    <p class="muted">tally.data.n: <output id="n"></output> · handle.error: <output id="error"></output></p>
    <div class="row"><button id="write">Draw, and write to the tally from the draw</button><button id="plain">Draw without writing</button></div>`;
  const store = new Store().register(Tally);
  const tally = store.local('tally', 'page', { n: 0 });
  let writes = false;

  const line = stage.querySelector('#line');
  const view = track(line, () => {
    line.textContent = 'drawn';
    if (writes) store.apply(tally, { patch: { n: 1 } });    // a side effect: draws must only read
  });
  const draw = async (write) => {
    writes = write;
    store.apply(tally, { patch: { n: 0 } });
    view.request_update('button');
    await settled();
    stage.querySelector('#n').textContent = tally.data.n;
    stage.querySelector('#error').textContent = view.error?.message ?? 'null';
  };
  draw(false);
  stage.querySelector('#development').onchange = (event) => configure({ development: event.target.checked });
  stage.querySelector('#write').onclick = () => draw(true);
  stage.querySelector('#plain').onclick = () => draw(false);
  return () => { view.disconnect(); configure({ development: true }); };
}

export async function check(stage, { click, text, until }) {
  const state = () => stage.querySelector('#line').dataset.gadState ?? '';
  const step = async (id) => {
    stage.querySelector('#error').textContent = '';
    click(id);
    await until(() => text('#error') !== '', `the draw after ${id}`);
    return `n ${text('#n')} | ${text('#error')} | state "${state()}"`;
  };
  await until(() => text('#error') === 'null', 'the first draw');
  const saw = { on: await step('#write'), mended: await step('#plain') };
  click('#development');
  saw.off = await step('#write');
  click('#development');
  saw.on_again = await step('#write');
  const refused = 'n 0 | a draw wrote tally#page.doc_old: draws are free of side effects | state "error"';
  const ok = saw.on === refused && saw.mended === 'n 0 | null | state ""' && saw.off === 'n 1 | null | state ""' && saw.on_again === refused;
  return { ok, ...saw };
}
