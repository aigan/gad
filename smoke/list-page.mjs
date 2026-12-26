// The browser half of the large-list tests (test/link-hub.test.mjs is the
// node half): a list that stays still however its delivery is chunked. Each
// chunking feeds a fresh Store through its Link the frames a hub would send,
// and every draw is checked: every listed member in the list's own order, a
// member without data drawn in its own slot with its state, and every row the
// same element from its first draw to the last.
import { world } from '../gad/engine.mjs';
import { Doc } from '../gad/doc.mjs';
import { Store } from '../gad/store.mjs';
import { Collection } from '../gad/collection.mjs';
import { Link } from '../gad/link.mjs';
import { html, render } from './lit-html/lit-html.mjs';
import { repeat as keyed } from './lit-html/directives/repeat.mjs';

class Job extends Doc { static kind = 'job'; }
class Jobs extends Collection { static kind = 'jobs'; }

// Twenty equal groups let both sizes exercise the same partial lists and delivery order.
const groupSize = new URLSearchParams(location.search).has('measure') ? 50 : 2;
const N = groupSize * 20;
const key_of = (i) => `j${i}`;
const member = (i) => ({ kind: 'job', key: key_of(i) });
const range = (from, to) => Array.from({ length: to - from }, (_, i) => from + i);
const groups = (from, to) => range(from * groupSize, to * groupSize);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A tab on a link whose connection this page speaks the hub's half of, drawing
 * the board's rows. `send(changes, {ver_g, pushed})` delivers one `tx`;
 * `check()` compares the last draw with what the list names.
 */
async function tab() {
  const store = new Store().register(Job, Jobs);
  let deliver = null;
  const transport = ({ on_message }) => { deliver = on_message; return { send: () => {}, close: () => {} }; };
  const link = new Link({ store, transport, retry_ms: 1 });
  link.start();
  deliver({ type: 'welcome', ver_base: 'H1', build: 'dev', actor: 'user:ann' });
  const board = store.doc('jobs', 'board');
  // A list element of its own: Lit keeps its place markers in it.
  const ul = document.createElement('ul');
  document.getElementById('rows').replaceWith(ul);
  ul.id = 'rows';
  const first = new Map(); // row id → its element at its first draw
  const faults = [];
  let draws = 0;
  const check = () => {
    const rows = board.combined()?.rows;
    if (rows === undefined) return;
    const lis = [...ul.children];
    if (lis.length !== rows.length) faults.push(`draw ${draws}: ${lis.length} elements for ${rows.length} rows`);
    rows.forEach((r, i) => {
      const li = lis[i];
      if (li?.dataset.id !== r.id) { faults.push(`draw ${draws}: slot ${i} shows ${li?.dataset.id}, not ${r.id}`); return; }
      const at = first.get(r.id);
      if (at === undefined) first.set(r.id, li);
      else if (at !== li) faults.push(`draw ${draws}: ${r.id} has a new element`);
      const text = r.doc.data ? r.doc.data.title : r.doc.shown_state;
      if (li.textContent !== text) faults.push(`draw ${draws}: ${r.id} shows ${li.textContent}, not ${text}`);
    });
  };
  const draw = world.repeat(() => {
    const shown = board.combined();
    if (shown === undefined) return;
    render(html`${keyed(shown.rows, (r) => r.id, (r) => html`<li data-id=${r.id}>${r.doc.data ? r.doc.data.title : r.doc.shown_state}</li>`)}`, ul);
    draws++;
    check();
  });
  const send = (changes, { ver_g = 1, pushed = false } = {}) => deliver({ type: 'tx', owner: 'r1', ver_base: 'A', ver_g,
    changes: changes.map((c) => ({ ...c, flux: null, viewers: null, lock: null, not_live: null, ...(pushed ? { pushed: true } : {}) })) });
  const list = (keys, ver_g = 1) => send([{ kind: 'jobs', key: 'board', data: {}, members: keys.map(member) }], { ver_g });
  const jobs = (keys, ver_g = 1) => send(keys.map((i) => ({ kind: 'job', key: key_of(i), data: { title: `job ${i}` } })), { ver_g, pushed: true });
  const end = () => {
    check();
    const rows = board.combined()?.rows ?? [];
    const result = { ok: !faults.length && rows.length === N && rows.every((r) => r.doc.data), draws, rows: rows.length, faults: faults.slice(0, 5) };
    draw.dispose();
    link.stop();
    return result;
  };
  return { list, jobs, end, ul };
}

// The list first, all of it, then ten batches of members with gaps between, out of order.
async function list_then_batches() {
  const t = await tab();
  t.list(range(0, N));
  for (const b of [3, 0, 9, 1, 5, 2, 8, 4, 7, 6]) { t.jobs(groups(b * 2, b * 2 + 2)); await pause(5); }
  return t.end();
}

// The list in pieces, each naming more of it in its own order, with some members between.
async function list_in_pieces() {
  const t = await tab();
  t.list(groups(0, 5), 1);
  t.jobs(groups(0, 2), 1);
  await pause(5);
  t.list(groups(0, 12), 2);
  t.jobs(groups(8, 12), 2);
  await pause(5);
  t.list(range(0, N), 3);
  t.jobs(groups(2, 8), 3);
  t.jobs(groups(12, 20), 3);
  return t.end();
}

// Every member before the list that names them.
async function members_then_list() {
  const t = await tab();
  t.jobs(range(0, N));
  await pause(5);
  t.list(range(0, N));
  return t.end();
}

// Every group of members is sent twice at the same version, as the probe saw.
async function members_twice() {
  const t = await tab();
  t.list(range(0, N));
  for (let i = 0; i < 20; i++) {
    t.jobs(groups(i, i + 1));
    t.jobs(groups(i, i + 1));
    await pause(1);
  }
  return t.end();
}

const result = {};
for (const [name, run] of Object.entries({ list_then_batches, list_in_pieces, members_then_list, members_twice })) {
  try { result[name] = await run(); } catch (e) { result[name] = { ok: false, error: String(e?.stack ?? e) }; }
}
const passed = Object.values(result).every((r) => r.ok);
document.getElementById('result').textContent = JSON.stringify(result, null, 2);
document.body.dataset.smoke = passed ? 'pass' : 'fail';
