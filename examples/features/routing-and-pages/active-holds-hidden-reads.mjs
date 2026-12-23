// Gating an inactive panel's draws and reads. Each panel shares one active() handle between
// track and request. The active panel draws and loads; the inactive panel neither draws nor
// loads until shown, and refreshes asked while inactive are owed and run once on show().
import { Doc, Store } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { request, active } from '../../../gad/request.mjs';

class Report extends Doc { static kind = 'held_report'; }
// A request-fed kind: its data comes from this function, here after 150 ms. `loads` counts its calls.
const loads = { a: 0, b: 0 };
let on_load = () => {};
const reports = request(Report, async (key) => {
  loads[key] += 1;
  on_load();
  await new Promise((resolve) => setTimeout(resolve, 150));
  return { text: `report ${key}, load ${loads[key]}` };
});

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="refresh">Refresh both</button><button id="show">Show panel b</button></div>
    <div class="tabs">${['a', 'b'].map((key) => `<section class="tab" id="${key}"><h4>panel ${key} · <span class="shown"></span></h4>
      <p class="muted">loads: <output class="loads"></output> · owed: <output class="owed"></output></p>
      <p class="body">not drawn yet</p></section>`).join('')}</div>`;
  loads.a = loads.b = 0;
  const store = new Store().register(Report);
  const panels = ['a', 'b'].map((key) => {
    const host = stage.querySelector(`#${key}`);
    const hold = active(key === 'a'); // panel a starts active, panel b inactive
    const view = track(host, () => {
      const doc = store.doc('held_report', key);
      reports.read(doc, { active: hold }); // a join: asked on every draw, read once
      host.querySelector('.body').textContent = doc.data?.text ?? 'loading…';
    }, { active: hold });
    return { key, host, hold, view };
  });
  // loads and owed are plain numbers, not docs, so the demo writes them out itself.
  const status = on_load = () => {
    for (const { key, host, hold } of panels) {
      host.querySelector('.shown').textContent = hold.shown ? 'shown' : 'hidden';
      host.querySelector('.loads').textContent = loads[key];
      host.querySelector('.owed').textContent = hold.owed;
    }
  };
  // `again` asks for one more read. Through a hidden hold it is owed instead.
  stage.querySelector('#refresh').onclick = () => {
    for (const { key, hold } of panels) reports.read(store.doc('held_report', key), { mode: 'again', active: hold });
    status();
  };
  stage.querySelector('#show').onclick = () => { panels[1].hold.show(); status(); };
  queueMicrotask(status);

  // A read still pending is cancelled, so that it cannot count a load in the next run.
  return () => {
    on_load = () => {};
    for (const { key, view } of panels) { reports.cancel(store.doc('held_report', key)); view.disconnect(); }
  };
}

export async function check(stage, { click, text, until, sleep }) {
  const saw = () => ({ a: `${text('#a .loads')}/${text('#a .owed')} ${text('#a .body')}`, b: `${text('#b .loads')}/${text('#b .owed')} ${text('#b .body')}` });
  await until(() => text('#a .body') === 'report a, load 1', 'panel a read');
  const first = saw();
  click('#refresh');
  await until(() => text('#a .body') === 'report a, load 2', 'the first refresh of a');
  click('#refresh');
  await until(() => text('#a .body') === 'report a, load 3', 'the second refresh of a');
  await sleep(200); // long enough for a load of b to have run, had one started
  const hidden = saw();
  click('#show');
  await until(() => text('#b .body') === 'report b, load 1', 'panel b read');
  await sleep(300); // and for a second load of b
  const shown = saw();
  const ok = first.a === '1/0 report a, load 1' && first.b === '0/0 not drawn yet'
    && hidden.a === '3/0 report a, load 3' && hidden.b === '0/1 not drawn yet'
    && shown.b === '1/0 report b, load 1' && text('#b .shown') === 'shown';
  return { ok, first, hidden, shown };
}
