// The TODO demo's automated checks: each behaviour as one scenario on a world
// of its own (world.mjs), drawn by the example's element in a real browser.
// Each scenario returns {ok, ...what it saw}; the page posts them all to
// /smoke-ctl/result (tools/smoke.mjs demos).
import { configure, track, settled } from '../../gad/track.mjs';
import { UPDATING_AFTER_MS } from '../../gad/doc.mjs';
import { make_world } from './world.mjs';
import './der.mjs';
import './list.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
async function until(pred, what, ms = 5000) {
  const t0 = performance.now();
  while (!pred()) {
    if (performance.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
  return Math.round(performance.now() - t0);
}

const stage = document.getElementById('tabs');
function mount(tab, after) {
  const el = document.createElement('example-todo-der');
  el.id = tab.name;
  el.store = tab.store;
  after(() => el.remove());
  stage.append(el);
  return el;
}
const li = (el, key) => el.querySelector(`li[data-key="${key}"]`);
const names = (el) => [...el.querySelectorAll('li .name')].map((s) => s.textContent);
const percents = (el) => [...el.querySelectorAll('.percent')].map((p) => p.textContent);
const drawn = (el) => el.querySelectorAll('li').length === 4;

function scenario_world(after) {
  const world = make_world();
  after(() => { for (const tab of world.tabs) tab.link.stop(); });
  return world;
}

// A world with two tabs, ann and bo, both drawn.
async function pair(after) {
  const world = scenario_world(after);
  const ann = world.tab('ann');
  const bo = world.tab('bo');
  const a = mount(ann, after);
  const b = mount(bo, after);
  await until(() => drawn(a) && drawn(b), 'both tabs drawn');
  return { world, ann, bo, a, b };
}

const scenarios = {
  // Tracking: both tabs draw the hub's state, a source commit redraws both,
  // and a view that read only another todo is not drawn again.
  async tracking(after) {
    const w = await pair(after);
    const badge = document.createElement('div');
    const t2 = track(badge, () => { badge.textContent = w.ann.store.doc('todo', 't2').data?.name ?? ''; }, { name: 'badge' });
    after(() => { t2.disconnect(); badge.remove(); });
    stage.append(badge);
    await settled();
    const before = { a: w.a.handle.draws, b: w.b.handle.draws, badge: t2.draws };
    w.world.source.commit([{ kind: 'todo', key: 't3', patch: { done: true } }]);
    await until(() => percents(w.a)[1] === '50% done' && percents(w.b)[1] === '50% done', 'the commit in both tabs');
    await settled();
    const draws = { a: w.a.handle.draws - before.a, b: w.b.handle.draws - before.b, badge: t2.draws - before.badge };
    const out = { names: names(w.a), same: names(w.a).join() === names(w.b).join(), percents: percents(w.a), draws };
    return { ok: out.same && draws.a === 1 && draws.b === 1 && draws.badge === 0, ...out };
  },

  // Loading: on a slow hub the host shows data-gad-state=initiating, with no
  // aria-busy, for the one delay, then loading with aria-busy, then the data.
  async loading(after) {
    const world = scenario_world(after);
    const loaded = Promise.withResolvers();
    after(() => loaded.resolve());
    world.source.load = () => loaded.promise;
    const tab = world.tab('ann');
    const t0 = performance.now();
    const el = mount(tab, after);
    const state = () => `${el.getAttribute('data-gad-state') ?? ''}|${el.getAttribute('aria-busy') ?? ''}`;
    const seen = [{ at: 0, state: state() }];
    await until(() => state() !== seen[0].state, 'loading indicator');
    seen.push({ at: Math.round(performance.now() - t0), state: state() });
    loaded.resolve();
    await until(() => drawn(el), 'loaded rows');
    const out = { seen, rows: el.querySelectorAll('li').length, state_after: el.getAttribute('data-gad-state') };
    return { ok: seen[0].state === 'initiating|' && seen[1].state === 'loading|true' && seen[1].at >= UPDATING_AFTER_MS && out.rows === 4 && out.state_after === null, ...out };
  },

  // Acknowledgement: bo's change is a surprise in ann's tab, shown beside
  // doc_old until ann acknowledges it; in bo's own tab it is expected.
  async acknowledgement(after) {
    const w = await pair(after);
    await w.bo.store.doc('todo', 't1').action('set', { name: 'Buy oat milk' });
    await until(() => li(w.a, 't1')?.getAttribute('data-state') === 'changed', 'the surprise in ann\'s tab');
    const shown = { ann: li(w.a, 't1').querySelector('.was')?.textContent, bo: li(w.b, 't1').getAttribute('data-state'),
      old: w.ann.store.doc('todo', 't1').doc_old.name, db: w.ann.store.doc('todo', 't1').data.name };
    li(w.a, 't1').querySelector('button.ack').click();
    await until(() => li(w.a, 't1').getAttribute('data-state') === 'normal', 'acknowledged');
    const was = li(w.a, 't1').querySelector('.was');
    return { ok: shown.ann?.startsWith('was "Buy milk"') && shown.bo === 'normal' && shown.old === 'Buy milk' && shown.db === 'Buy oat milk' && was === null, ...shown };
  },

  // Flux: bo says it is editing a todo's name; ann's row shows it, and stops when bo does.
  async flux(after) {
    const w = await pair(after);
    const t1 = w.bo.store.doc('todo', 't1');
    await w.bo.link.flux(t1, { field: 'name', value: 'Buy m' });
    await until(() => li(w.a, 't1')?.getAttribute('data-state') === 'flux', 'flux in ann\'s tab');
    const shown = li(w.a, 't1').querySelector('.flux')?.textContent;
    await w.bo.link.unflux(t1, 'name');
    await until(() => li(w.a, 't1')?.getAttribute('data-state') === 'normal', 'flux gone');
    const other = w.world.tab('ann2', w.ann.actor);
    const second = mount(other, after);
    await until(() => drawn(second), 'another tab for ann');
    await other.link.flux(other.store.doc('todo', 't1'), { field: 'name', value: 'Buy m' });
    await until(() => li(w.a, 't1')?.querySelector('.flux'), 'ann sees her other edit');
    const reminder = li(w.a, 't1').querySelector('.flux').textContent;
    return { ok: shown === '✎ name by user:bo' && reminder === 'You’re editing name in another tab.', shown, reminder };
  },

  // Failure per value: t4's label throws; its row shows the error, its
  // siblings and the other tab still draw, and explain gives the provenance.
  async failure_per_value(after, reported) {
    const w = await pair(after);
    const failed = li(w.a, 't4');
    const explain = w.ann.store.doc('todo', 't4').explain('label');
    const out = { failed: failed?.className, text: failed?.textContent, siblings: names(w.a), host_state: w.a.getAttribute('data-gad-state'),
      other_tab: names(w.b).length, provenance: explain.provenance, reported: reported.some((r) => r.includes('no label')) };
    return { ok: out.failed === 'failed' && out.siblings.length === 3 && out.host_state === null && out.other_tab === 3
      && out.provenance.includes('todo#t4.label') && out.reported, ...out };
  },

  // Local and derived docs: ann's filter is a local doc only ann's tab
  // reads; the groups are derived docs, never subscribed.
  async local_and_derived(after) {
    const w = await pair(after);
    w.a.querySelector('.open-only').click();
    await until(() => !li(w.a, 't2'), 'done todos hidden in ann\'s tab');
    const subscribed = [...w.ann.link.wants.keys()];
    const stats = w.ann.store.stats();
    const out = { ann: names(w.a), bo: names(w.b).length, subscribed, locals: stats.locals, groups: stats.kinds.todo_group?.docs };
    return { ok: out.ann.length === 2 && out.bo === 3 && !subscribed.some((id) => id.includes('todo_group') || id.includes('filter'))
      && out.locals >= 1 && out.groups === 2, ...out };
  },

  // Actions and their jobs: a click shows the job in the first frame after
  // it, then the job clears with the answer and the other tab shows the change.
  async actions_and_jobs(after) {
    const w = await pair(after);
    // A throttled tab can finish a round trip between frames. Keep the write pending through the first paint.
    const release = Promise.withResolvers();
    const actions = w.world.source.actions.todo;
    const set = actions.set;
    actions.set = async function (params, tx) {
      await release.promise;
      return set.call(this, params, tx);
    };
    const start = await frame();
    const t0 = performance.now();
    li(w.a, 't3').querySelector('input[type=checkbox]').click();
    const t_frame = await frame();
    const in_frame = li(w.a, 't3').getAttribute('data-state');
    release.resolve();
    const job_ms = Math.round(t_frame - t0);
    const cleared = await until(() => li(w.a, 't3').getAttribute('data-state') === 'normal', 'the job cleared');
    await until(() => li(w.b, 't3').querySelector('input').checked, 'the change in bo\'s tab');
    const out = { in_frame, click_to_job_ms: job_ms, display_refresh_ms: Math.round(t_frame - start), cleared_ms: cleared, checked: li(w.a, 't3').querySelector('input').checked };
    return { ok: in_frame === 'updating' && out.checked, ...out };
  },

  // An upgrade with requests in flight: ann's slow action is acked by the old
  // hub, ann and bo each have one in transit as it stops, and ann sends one
  // after. Every action is answered once and ran once, nothing is abandoned,
  // and neither tab shows a disconnect. Ann's two writes to t1 queue, so the
  // second carries the version the first produced.
  async upgrade_in_flight(after) {
    const w = await pair(after);
    const net = { ann: new Set(), bo: new Set() };
    let watching = true;
    const watch = (async () => { while (watching) { net.ann.add(w.ann.store.net.link); net.bo.add(w.bo.store.net.link); await sleep(1); } })();
    after(() => { watching = false; return watch; });
    after(() => w.world.release());
    const doc = (tab, key) => tab.store.doc('todo', key);
    const answers = [];
    const answer = (what, p) => p.then((result) => answers.push({ what, result }), (error) => answers.push({ what, error: error.why ?? error.message }));
    const hold = answer('ann hold t3', doc(w.ann, 't3').action('hold', {}));
    await until(() => w.world.held.has('t3'), 'the hold running in the source');
    w.world.slow(30);
    const transit = [answer('bo set t2', doc(w.bo, 't2').action('set', { done: false })), answer('ann set t1', doc(w.ann, 't1').action('set', { done: true }, { queue: true }))];
    const stopped = w.world.upgrade();
    await sleep(100);
    const late = answer('ann set t1 name', doc(w.ann, 't1').action('set', { name: 'Buy milk now' }, { queue: true }));
    await sleep(100);
    w.world.release();
    await Promise.all([hold, ...transit, late]);
    const report = await stopped;
    watching = false;
    const want = { t1: 'Buy milk now|true', t2: 'Write the quarterly report|false', t3: 'Call mom|true' };
    const shown = (tab) => Object.fromEntries(Object.keys(want).map((k) => [k, `${doc(tab, k).data.name}|${doc(tab, k).data.done}`]));
    await until(() => JSON.stringify(shown(w.ann)) === JSON.stringify(want) && JSON.stringify(shown(w.bo)) === JSON.stringify(want), 'both tabs at the source\'s state');
    const out = { answers, runs: { ...w.world.runs }, forced: report.forced, resent: { ann: w.ann.link.resent, bo: w.bo.link.resent },
      net: { ann: [...net.ann], bo: [...net.bo] }, hubs: w.world.hub().ver_base };
    return { ok: answers.length === 4 && answers.every((a) => !a.error) && out.runs.hold === 1 && out.runs.set === 3 && out.forced.length === 0
      && out.net.ann.join() === 'up' && out.net.bo.join() === 'up', ...out };
  },

  // The tentative way to add: the entry row is a doc the source reserved for this tab alone. On a
  // slow hub what ann types is a row of the list in the first draw after the add, as the same
  // doc, with the next entry row already there; bo sees nothing of it before, and the row after.
  async tentative_add(after) {
    const world = scenario_world(after);
    const ann = world.tab('ann');
    const bo = world.tab('bo');
    const list_of = (tab) => {
      const el = document.createElement('example-todo-list');
      el.id = `${tab.name}-list`;
      el.store = tab.store;
      after(() => el.remove());
      stage.append(el);
      return el;
    };
    const a = list_of(ann);
    const b = list_of(bo);
    const entry = (el) => el.querySelector('li.entry');
    const item = (el, key) => el.querySelector(`li[data-key="${key}"]:not(.entry)`);
    // Both pages hold an entry doc and a spare before anybody types.
    const ready = (el) => entry(el) && el.slots.data.spare;
    const todo_add = world.source.actions.todo_list.todo_add;
    const add = async (text) => {
      // One spare covers one add for each round trip to the hub: the next is asked for at the add.
      await until(() => ready(a), 'the entry row and its spare');
      const key = entry(a).dataset.key;
      const doc = ann.store.doc('todo', key);
      const before = { tentative: doc.tentative, stored: world.source.docs.has(`todo/${key}`), in_bo: bo.store.docs.get(`todo#${key}`)?.data !== undefined };
      const input = entry(a).querySelector('input');
      input.value = text;
      input.dispatchEvent(new Event('input'));
      const commit = Promise.withResolvers();
      world.source.actions.todo_list.todo_add = async function (params, tx) {
        await commit.promise;
        return todo_add.call(this, params, tx);
      };
      let at_once;
      try {
        entry(a).querySelector('form').requestSubmit();
        await settled();
        at_once = { tag: item(a, key)?.dataset.tag, name: item(a, key)?.querySelector('.name').textContent,
          next: entry(a)?.dataset.key, stored: world.source.docs.has(`todo/${key}`), in_bo: !!item(b, key) };
      } finally {
        commit.resolve();
      }
      await until(() => item(a, key)?.dataset.tag === 'current' && item(b, key), `${key} stored and in both tabs`);
      return { key, before, at_once, same: ann.store.doc('todo', key) === doc, tentative_after: doc.tentative,
        name: item(b, key).querySelector('.name').textContent };
    };
    const good = (r, text) => r.before.tentative === true && r.before.stored === false && r.before.in_bo === false
      && r.at_once.tag === 'new' && r.at_once.name === text && !!r.at_once.next && r.at_once.next !== r.key
      && !r.at_once.stored && !r.at_once.in_bo
      && r.same && r.tentative_after === false && r.name === text;
    await until(() => ready(a) && ready(b), 'an entry row and a spare in both tabs');
    const first = await add('Buy oat milk');
    const second = await add('Call the plumber');
    const members = world.source.docs.get('todo_list/main').members.map((m) => m.key);
    const out = { first, second, members, runs: { ...world.runs } };
    return { ok: good(first, 'Buy oat milk') && good(second, 'Call the plumber') && second.key === first.at_once.next
      && members.join() === `${first.key},${second.key}` && out.runs.todo_add === 2, ...out };
  },

  // The developer's view: stats, why each host drew, and why a value is what it is.
  async tooling(after) {
    const w = await pair(after);
    w.world.source.commit([{ kind: 'todo', key: 't1', patch: { done: true } }]);
    await until(() => li(w.a, 't1')?.querySelector('input').checked, 'the commit drawn');
    const stats = w.ann.store.stats();
    const explain = w.ann.store.doc('todo_group', 'main/short').explain('percent_done');
    const out = { reasons: w.a.handle.reasons, draws: w.a.handle.draws, explain, docs: stats.kinds.todo?.docs, observed: stats.observed,
      hits: Object.keys(stats.hits).length, computed: Object.keys(stats.computed) };
    return { ok: out.reasons.includes('connect') && out.reasons.includes('change') && out.docs === 4 && out.observed > 0 && out.hits > 0
      && typeof explain.value === 'number' && explain.inputs.some((i) => i.startsWith('todo#')) && out.computed.includes('todo_group.percent_done'), ...out };
  },
};

const results = {};
for (const [name, run] of Object.entries(scenarios)) {
  const cleanups = [];
  const errors = [];
  const reported = [];
  configure({ development: true, report: (error, handle) => reported.push(`${handle?.name}: ${error.message}`) });
  try {
    results[name] = await run((cleanup) => cleanups.push(cleanup), reported);
  } catch (error) {
    errors.push(error);
  } finally {
    for (const cleanup of cleanups.reverse()) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
  }
  if (errors.length) results[name] = { ok: false, error: errors.map((error) => `${error.message}\n${error.stack}`).join('\n') };
}
const pass = Object.values(results).every((r) => r.ok);
document.body.dataset.smoke = pass ? 'pass' : 'fail';
const text = JSON.stringify(results, null, 1);
document.getElementById('result').textContent = text;
await fetch('/smoke-ctl/result', { method: 'POST', body: `<body data-smoke="${pass ? 'pass' : 'fail'}"><pre id="result">${text}</pre>` }).catch(() => {});
