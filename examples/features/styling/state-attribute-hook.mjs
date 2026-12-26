// The styling hook. track writes data-gad-state on a host: the highest state among the docs its
// draw read, and aria-busy while that is loading or updating. The draw below sets no class and no
// colour: the rules in the text box do all of it, and the box can be edited.
import { Doc } from '../../../gad/doc.mjs';
import { configure, track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class Pane extends Doc { static kind = 'pane'; }   // page state: a third item on show, and a broken draw

const RULES = `#hook { border: 3px solid transparent; padding: .3rem .6rem; }
#hook[data-gad-state="locked"]   { border-style: dashed; border-color: gray; }
#hook[data-gad-state="flux"]     { border-color: orange; }
#hook[data-gad-state="stale"]    { border-color: gold; }
#hook[data-gad-state="updating"] { border-color: steelblue; }
#hook[data-gad-state="initiating"] { border-style: dotted; border-color: lightgray; }
#hook[data-gad-state="loading"]  { border-style: dotted; border-color: steelblue; }
#hook[data-gad-state="error"]    { border-color: crimson; }
#hook[aria-busy="true"]          { cursor: progress; }`;

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <p class="value" id="hook"></p>
    <p class="muted">data-gad-state: <output id="state"></output> · aria-busy: <output id="busy"></output> · draws: <output id="draws">0</output></p>
    <label class="row"><input type="checkbox" id="lock"> The source locks Milk</label>
    <label class="row"><input type="checkbox" id="flux"> Bo is about to rename Bread</label>
    <label class="row"><input type="checkbox" id="stale"> The source cannot keep Milk live</label>
    <label class="row"><input type="checkbox" id="break"> Break the draw</label>
    <label class="row"><input type="checkbox" id="slow"> Slow hub: 0.8 s each way</label>
    <div class="row"><button id="rename">Ann renames Bread</button><button id="third">Ann shows a third item</button></div>
    <textarea id="css" rows="8" cols="58" spellcheck="false" aria-label="The page's rules for the host"></textarea>`;
  const world = make_world({ kinds: [Item, Pane],
    docs: ['Milk', 'Bread', 'Eggs'].map((name, i) => ({ kind: 'item', key: `i${i + 1}`, data: { name } })),
    actions: { item: { rename({ name }, tx) { tx.set(this, { name }); } } },
    link: { ack_min_ms: 3000 } });   // a link takes a hub silent for a second for dead; this one is slow on purpose
  const ann = world.tab('ann');
  const bo = world.tab('bo');
  const pane = ann.store.local('pane', 'page', { third: false, broken: false });
  const $ = (id) => stage.querySelector(id);

  // The draw reads two or three items and writes their names. It never looks at a state.
  const host = $('#hook');
  // A draw that throws is reported. The page has one reporter; this one hands the error to the host as an event.
  configure({ report: (error, handle) => handle.host.dispatchEvent(new CustomEvent('gad-report', { bubbles: true, detail: error })) });
  host.addEventListener('gad-report', ({ detail }) => log(`reported: ${detail.message}`));
  let draws = 0;
  const view = track(host, () => {
    $('#draws').textContent = ++draws;
    if (pane.data.broken) throw new Error('this draw is broken');
    const items = ['i1', 'i2', ...(pane.data.third ? ['i3'] : [])].map((key) => ann.store.doc('item', key));
    host.textContent = need(...items.map((item) => item.data)).map((data) => data.name).join(', ');
  });

  // The readout follows the attributes themselves: track changes them without a redraw.
  const read = () => { $('#state').textContent = host.dataset.gadState ?? '(none)'; $('#busy').textContent = host.getAttribute('aria-busy') ?? '(none)'; };
  const seen = new MutationObserver(read);
  seen.observe(host, { attributes: true });
  read();

  // The page's stylesheet: plain CSS on the two attributes.
  const sheet = stage.appendChild(document.createElement('style'));
  $('#css').value = sheet.textContent = RULES;
  $('#css').oninput = () => { sheet.textContent = $('#css').value; };

  // Each control puts one doc the host drew in a state. None of them touches the host.
  const commit = (fact) => world.source.commit([{ kind: 'item', key: 'i1', ...fact }]);
  $('#lock').onchange = (e) => commit({ lock: e.target.checked ? { why: 'closing' } : null });
  $('#stale').onchange = (e) => commit({ not_live: e.target.checked ? { why: 'its feed is down' } : null });
  const bos = bo.store.peek('item', 'i2');
  bo.link.sub(bos);
  $('#flux').onchange = (e) => (e.target.checked ? bo.link.flux(bos, { field: 'name', value: 'Rye bread' }) : bo.link.unflux(bos, 'name'));
  $('#break').onchange = (e) => ann.store.apply(pane, { patch: { broken: e.target.checked } });
  $('#slow').onchange = (e) => world.slow(e.target.checked ? 800 : 0);
  $('#rename').onclick = () => {
    const bread = ann.store.doc('item', 'i2');
    bread.action('rename', { name: bread.data.name === 'Bread' ? 'Rye bread' : 'Bread' }).catch((error) => log(`refused: ${error.why}`));
  };
  $('#third').onclick = () => ann.store.apply(pane, { patch: { third: !pane.data.third } });

  return () => { seen.disconnect(); view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, until, lines }) {
  const host = stage.querySelector('#hook');
  const now = () => `${text('#state')}/${text('#busy')}`;
  const saw = [];
  const step = async (control, want) => { click(control); await until(() => now() === want, `${control} to give ${want}, not ${now()}`); saw.push(`${control} ${now()}`); };
  await until(() => host.textContent === 'Milk, Bread' && now() === '(none)/(none)', 'the item drawn with no state');
  // Up the ladder: each state, on one doc or the other, outranks the ones already there.
  const before = text('#draws');
  await step('#lock', 'locked/(none)');
  const dashed = getComputedStyle(host).borderTopStyle;
  await step('#flux', 'flux/(none)');
  await step('#stale', 'stale/(none)');
  const draws = text('#draws');   // the attribute changed three times and the draw never ran
  await step('#break', 'error/(none)');
  // And down again: the next lower one shows.
  await step('#break', 'stale/(none)');
  await step('#stale', 'flux/(none)');
  // The reader's own rule for a state applies without a line of script.
  type('#css', '#hook[data-gad-state="flux"] { border: 5px double green; }');
  const edited = getComputedStyle(host).borderTopStyle;
  await step('#flux', 'locked/(none)');
  await step('#lock', '(none)/(none)');
  // The two busy states, on a slow hub.
  click('#slow');
  await step('#rename', 'updating/true');
  await until(() => now() === '(none)/(none)' && host.textContent === 'Milk, Rye bread', 'the rename answered');
  const t0 = performance.now();
  click('#third');
  const quiet = new Set();   // what the host showed before loading did: initiating, for a second, and not busy
  await until(() => { if (now() === 'loading/true') return true; quiet.add(now()); return false; }, 'the third item to give loading');
  const waited = performance.now() - t0;
  await until(() => now() === '(none)/(none)' && host.textContent === 'Milk, Rye bread, Eggs', 'the third item drawn');
  const reported = lines().join();
  const ok = dashed === 'dashed' && edited === 'double' && draws === before && waited >= 900 && quiet.has('initiating/(none)') && [...quiet].every((was) => ['(none)/(none)', 'initiating/(none)'].includes(was)) && reported === 'reported: this draw is broken';
  return { ok, dashed, edited, before, draws, waited, quiet: [...quiet], reported, saw };
}
