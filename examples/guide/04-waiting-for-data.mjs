// Step 4: waiting for data. The item is at the source, so the store has nothing to show until
// the hub has answered. The draw asks for the data with need() and holds no test for "not here
// yet"; Gad marks the host while it waits.
import { Doc } from '../../gad/doc.mjs';
import { track, need } from '../../gad/track.mjs';
import { make_world } from '../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <p class="value" id="item"></p>
    <p class="muted">the draw ran: <output id="runs">0</output></p>
    <div class="row">
      <label><input type="checkbox" id="slow"> Slow hub: 1 s a message</label>
      <button id="again">Read the item again</button>
    </div>`;
  const host = stage.querySelector('#item');
  let world, view, t0;
  const at = () => `${((performance.now() - t0) / 1000).toFixed(1)} s:`;

  // Evidence only: a line in the log each time Gad changes the state it writes on the host.
  const watch = new MutationObserver(() => {
    const state = host.getAttribute('data-gad-state');
    const busy = host.getAttribute('aria-busy');
    log(at(), state ? `data-gad-state="${state}"${busy ? ` aria-busy="${busy}"` : ''}` : 'data-gad-state removed');
  });
  watch.observe(host, { attributeFilter: ['data-gad-state'] });

  // A new source, hub, store and link each time, so the store starts without the item.
  function read() {
    view?.disconnect();
    world?.stop();
    watch.takeRecords();
    host.textContent = '';
    world = make_world({ kinds: [Item], docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk', done: false } }] });
    world.slow(stage.querySelector('#slow').checked ? 1000 : 0);
    const { store } = world.tab('ann');
    t0 = performance.now();
    let runs = 0;

    view = track(host, () => {
      stage.querySelector('#runs').textContent = ++runs;
      // Reading the doc asks the hub for it. Until its data is here, need() ends this run of
      // the draw; Gad runs the draw again when the data arrives.
      const [data] = need(store.doc('item', 'i1').data);
      host.textContent = `${data.done ? '☑' : '☐'} ${data.name}`;
      log(at(), `drew ${data.name}`);
    });
  }
  stage.querySelector('#again').onclick = read;
  read();

  return () => { watch.disconnect(); view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, lines }) {
  const host = stage.querySelector('#item');
  const state = () => host.getAttribute('data-gad-state');
  const busy = () => host.getAttribute('aria-busy');
  // A fast hub: the host is marked initiating at once, the data is drawn and the mark removed; never loading.
  await until(() => text('#item') === '☐ Milk', 'the item drawn from a fast hub');
  const fast = { runs: text('#runs'), lines: lines() };

  // The slow hub: an empty line marked initiating, about 2 s later the loading state, about 1 s later the item.
  click('#slow');
  click('#again');
  const start = performance.now();
  const empty = { item: text('#item'), state: state(), busy: busy() };
  await until(() => state() === 'loading', 'the loading state on the host');
  const loading = { after: performance.now() - start, item: text('#item'), busy: busy(), runs: text('#runs'),
    printed: getComputedStyle(host, '::after').content };
  await until(() => text('#item') === '☐ Milk', 'the item drawn from a slow hub', 6000);
  const drawn = performance.now() - start - loading.after;
  await until(() => lines().at(-1)?.endsWith('data-gad-state removed'), 'the state removed');
  const slow = { drawn, state: state(), busy: busy(), runs: text('#runs'), lines: lines().slice(fast.lines.length) };

  // Unticked and read again: drawn at once, and the log gains initiating, the draw and the mark removed.
  const before = lines().length;
  click('#slow');
  click('#again');
  const reread = { empty: text('#item') };
  await until(() => text('#item') === '☐ Milk', 'the item drawn from the fast hub again');
  await new Promise((resolve) => setTimeout(resolve, 50)); // a state change would be logged a microtask after it
  Object.assign(reread, { runs: text('#runs'), state: state(), lines: lines().slice(before) });

  const drew_at_once = (seen) => seen.length === 3 && seen[0].endsWith('data-gad-state="initiating"')
    && seen[1].endsWith('drew Milk') && seen[2].endsWith('data-gad-state removed');
  const ok = fast.runs === '2' && drew_at_once(fast.lines)
    && empty.item === '' && empty.state === 'initiating' && empty.busy === null
    && loading.after >= 1800 && loading.item === '' && loading.busy === 'true'
    && loading.runs === '1' && loading.printed.includes('loading')
    && slow.drawn >= 800 && slow.state === null && slow.busy === null && slow.runs === '2'
    && slow.lines.length === 4 && slow.lines[0].endsWith('data-gad-state="initiating"')
    && slow.lines[1].endsWith('data-gad-state="loading" aria-busy="true"') && slow.lines[2].endsWith('drew Milk')
    && reread.empty === '' && reread.runs === '2' && reread.state === null
    && drew_at_once(reread.lines);
  return { ok, fast, empty, loading, slow, reread };
}
