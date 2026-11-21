// A reader of a large collection while its members load: Store and Link over an in-process fake
// hub, and a page that draws the collection and every member's data, as the Nexus job board does.
// After tt-skills' kept case `docs/findings/2026-11-17-large-job-board-delivery-gap/wait-timers-case.mjs`.
//
//   npm run measure:large -- --verify   # assert every full-size drawing and relay case
//   node scripts/large-collection.mjs [members=1691] [early=1100] [late_ms=1500] [answers=batched] [draw=flat]
//
// `answers`: `batched` answers the list and the first `early` member subs in one macrotask and
// the rest in one batch `late_ms` after that, as socket chunks reach a reader; `per-turn` answers the
// list and then each member sub in a macrotask of its own, so later members also wait past the
// one delay. `draw`: `flat` is one host that reads every member's data; `paced` is the same
// host with `{pace: 100}`; `cards` is a list host that reads `member_docs` and keeps one host
// per member by key (gad/README.md § Patterns for a page).
//
// It prints the longest event-loop block (a tick due every 20 ms), and the longest once rows were
// first drawn, when the last answer was sent
// and when every member was drawn with data, when rows were first drawn with only some members'
// data, the content draws of the list host and of all hosts, and how many times a member's
// shown state was read. This is Node evidence; a browser's event loop is not measured here.
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store, Doc } from '../gad/doc.mjs';
import { Collection } from '../gad/collection.mjs';
import { Link } from '../gad/link.mjs';
import { track, settled } from '../gad/track.mjs';

const VB = 'case-ver-base';

/** Run the case once and resolve with its measurements. */
export async function run({ members = 1691, early = 1100, late_ms = 1500, answers = 'batched', draw = 'flat', limit_ms = 30_000 } = {}) {
  let state_reads = 0;
  const shown_loading = new Set();
  class JobBoard extends Collection { static kind = 'job-board'; }
  class Job extends Doc {
    static kind = 'job';
    get shown_state() {
      state_reads++;
      const state = super.shown_state;
      if (state === 'loading') shown_loading.add(this.key);
      return state;
    }
  }
  const store = new Store();
  store.register(JobBoard, Job);
  const keys = Array.from({ length: members }, (_, i) => `job${String(i).padStart(5, '0')}`);
  const t0 = performance.now();
  const ms = () => Math.round(performance.now() - t0);
  let last_sent = null;
  let all_drawn = null;
  let partial = null;
  let answered = 0;

  // The fake hub: a welcome, then each sub answered with its tx and `ready`. It pushes no member
  // with the list, so the page asks for each one.
  const transport = ({ on_message }) => {
    const deliver = (msg) => on_message(msg);
    setTimeout(() => deliver({ type: 'welcome', ver_base: 'hub', build: 'case', actor: 'user:case' }), 0);
    const now = [];
    const late = [];
    let turns = Promise.resolve();
    let asked = 0;
    return {
      send(msg) {
        if (msg.type !== 'sub') return;
        const answer = () => {
          const change = msg.kind === 'job-board'
            ? { kind: 'job-board', key: 'live', data: { paused: false }, members: keys.map((key) => ({ kind: 'job', key })) }
            : { kind: 'job', key: msg.key, data: { status: 'held', title: msg.key } };
          deliver({ type: 'tx', owner: 'nexus:case', ver_base: VB, ver_g: 1, changes: [change] });
          deliver({ type: 'ready', id: msg.id, version: { ver_base: VB, ver_g: 1 } });
          if (msg.kind === 'job') { answered++; if (answered === members) last_sent = ms(); }
        };
        if (answers === 'per-turn') {
          turns = turns.then(() => new Promise((resolve) => setTimeout(() => { answer(); resolve(); }, 0)));
          return;
        }
        const is_early = msg.kind === 'job-board' || asked++ < early;
        const batch = is_early ? now : late;
        batch.push(answer);
        const send_batch = () => { for (const a of batch.splice(0)) a(); };
        // The late batch is timed from the macrotask after the early one was delivered, so its
        // members have waited past the one delay however long the reader took to apply the rest.
        if (batch.length === 1) setTimeout(is_early ? send_batch : () => setTimeout(send_batch, late_ms), 0);
      },
      close() {},
    };
  };

  const link = new Link({ store, transport });
  link.start();

  const stand_in = (name) => ({ localName: name, out: undefined, setAttribute() {}, removeAttribute() {} });
  const seen = (n) => {
    if (n > 0 && n < members && partial === null) partial = ms();
    if (n === members && all_drawn === null) all_drawn = ms();
  };
  const hosts = [];
  let list;
  if (draw === 'cards') {
    const cards = new Map();
    let with_data = 0;
    list = track(stand_in('list'), (h) => {
      const docs = store.doc('job-board', 'live').member_docs;
      if (docs === undefined) return;
      for (const doc of docs) {
        if (cards.has(doc)) continue;
        let had = false;
        cards.set(doc, track(stand_in('card'), (c) => {
          c.out = doc.data?.title;
          if (c.out !== undefined && !had) { had = true; seen(++with_data); }
        }));
      }
      h.out = docs.length;
    });
    hosts.push(list, { get draws() { let n = 0; for (const c of cards.values()) n += c.draws; return n; }, disconnect() { for (const c of cards.values()) c.disconnect(); } });
  } else {
    list = track(stand_in('list'), (h) => {
      const docs = store.doc('job-board', 'live').member_docs;
      if (docs === undefined) return;
      const rows = docs.map((d) => d.data?.title);
      const n = rows.filter((r) => r !== undefined).length;
      h.out = rows;
      seen(n);
    }, { pace: draw === 'paced' ? 100 : 0 });
    hosts.push(list);
  }

  // The longest block, and the longest after the block that drew the first rows: the first draw
  // asks for every member at once, a cost of its own, while what follows is members loading.
  let worst = 0;
  let worst_after = 0;
  let armed = false;
  let due = performance.now() + 20;
  const tick = setInterval(() => {
    const lag = performance.now() - due;
    worst = Math.max(worst, lag);
    if (armed) worst_after = Math.max(worst_after, lag);
    if (partial !== null) armed = true;
    due = performance.now() + 20;
  }, 20);

  await new Promise((resolve) => {
    const check = setInterval(() => {
      if (all_drawn !== null || ms() > limit_ms) { clearInterval(check); resolve(); }
    }, 20);
  });
  // A second past the last draw: timers still owed run and are measured.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  clearInterval(tick);
  const result = {
    members, early, late_ms, answers, draw,
    longest_event_loop_block_ms: Math.round(worst),
    longest_block_after_first_rows_ms: Math.round(worst_after),
    last_answer_sent_ms: last_sent,
    all_data_drawn_ms: all_drawn,
    partial_rows_drawn_ms: partial,
    list_draws: list.draws,
    all_draws: hosts.reduce((n, h) => n + h.draws, 0),
    state_reads, members_shown_loading: shown_loading.size,
  };
  for (const h of hosts) h.disconnect();
  link.stop();
  await settled();
  return result;
}

if (import.meta.url === `file://${process.argv[1]}` && process.argv[2] === '--verify') {
  const files = ['../test/large-collection.test.mjs', '../test/link-hub.test.mjs']
    .map((file) => fileURLToPath(new URL(file, import.meta.url)));
  const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1',
    '--test-name-pattern=a large collection loading|a collection relayed through a RemoteSource', ...files], {
    env: { ...process.env, GUX_MEASURE_LARGE: '1' }, stdio: 'inherit', timeout: 120_000,
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} else if (import.meta.url === `file://${process.argv[1]}`) {
  const [members, early, late_ms] = process.argv.slice(2, 5).map(Number);
  const [answers, draw] = process.argv.slice(5, 7);
  const result = await run({
    members: members || undefined, early: Number.isNaN(early) ? undefined : early,
    late_ms: late_ms || undefined, answers, draw,
  });
  console.log(JSON.stringify(result));
}
