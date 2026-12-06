// A list whose rows show before their docs arrive. The source answers the list at once, Bread
// after 0.6 s and Miso after 2 s. Each row is a host of its own that draws one doc.
import { Doc } from '../../../gad/doc.mjs';
import { Collection, collection_view } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'rb-item'; }
class List extends Collection { static kind = 'rb-list'; }
const ITEMS = [['a', 'Milk', 0], ['b', 'Bread', 600], ['c', 'Miso', 2000]];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default function demo(stage) {
  stage.innerHTML = '<ul id="rows"></ul><p class="muted">rows: <output id="count">0</output></p>';
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'rb-list', key: 'all', data: {}, members: ITEMS.map(([key]) => ({ kind: 'rb-item', key })) },
      ...ITEMS.map(([key, name]) => ({ kind: 'rb-item', key, data: { name } })),
    ],
    // A load that returns a promise makes the read of that doc wait: a slow detail.
    source: { load({ kind, key }) { if (kind === 'rb-item') return sleep(ITEMS.find(([k]) => k === key)[2]); } },
  });
  const ann = world.tab('ann');

  // The view reads the list's members only (`push_members: false`), so the hub sends no member
  // doc along with it. The list is known at once; each doc is read by the row that shows it.
  const view = collection_view(ann.store, 'rb-list', ['all'], { push_members: false });
  const list = stage.querySelector('#rows');
  const rows = new Map();                               // key → the row's track handle
  const drawn = track(list, () => {
    for (const { key } of view.combined()?.rows ?? []) {
      if (rows.has(key)) continue;
      const li = list.appendChild(document.createElement('li'));
      li.id = `row-${key}`;
      // A doc without data has a state of its own. track also writes data-gad-state="loading"
      // and aria-busy on the row once the load has taken a second.
      rows.set(key, track(li, () => {
        const item = ann.store.doc('rb-item', key);
        li.textContent = `${item.data?.name ?? '…'} (${item.shown_state})`;
      }));
    }
    stage.querySelector('#count').textContent = rows.size;
  });

  return () => { for (const row of rows.values()) row.disconnect(); drawn.disconnect(); view.dispose(); world.stop(); };
}

export async function check(stage, { text, until }) {
  const row = (key) => stage.querySelector(`#row-${key}`);
  // Everything each row ever showed: its text, then its data-gad-state.
  const t0 = performance.now();
  const seen = { a: [], b: [], c: [] };
  const note = () => {
    for (const key in seen) {
      const now = row(key) && `${row(key).textContent}|${row(key).getAttribute('data-gad-state') ?? ''}`;
      if (now && seen[key].at(-1) !== now) seen[key].push(now);
    }
  };
  const watch = new MutationObserver(note);
  watch.observe(stage, { subtree: true, childList: true, characterData: true, attributes: true });
  await until(() => text('#count') === '3' && text('#row-a') === 'Milk (normal)', 'three rows drawn, Milk with its data');
  const at_once = [text('#row-b'), text('#row-c')];
  await until(() => text('#row-b') === 'Bread (normal)', 'Bread arrived');
  const bread_ms = performance.now() - t0;
  const then = text('#row-c');
  await until(() => row('c').getAttribute('data-gad-state') === 'loading', 'the Miso row marked loading');
  const late = { text: text('#row-c'), busy: row('c').getAttribute('aria-busy'), ms: performance.now() - t0 };
  await until(() => text('#row-c') === 'Miso (normal)', 'Miso arrived');
  const end = { marked: row('c').hasAttribute('data-gad-state'), busy: row('c').hasAttribute('aria-busy'), ms: performance.now() - t0 };
  note();
  watch.disconnect();
  // Milk and Bread never said loading, in words or on the host; Miso did, and ended without it.
  const quiet = [...seen.a, ...seen.b].every((was) => !was.includes('loading'));
  // Timers never fire early, so these lower bounds hold on a slow machine too.
  const timed = bread_ms >= 500 && late.ms >= 800 && end.ms >= 1800;
  return { ok: at_once.join() === '… (initiating),… (initiating)' && quiet && then === '… (initiating)'
    && late.text === '… (loading)' && late.busy === 'true' && seen.c.at(-1) === 'Miso (normal)|' && !end.marked && !end.busy && timed,
    at_once, then, late, end, bread_ms, seen };
}
