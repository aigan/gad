// data-gad-state and aria-busy. The card draws two todos and never writes an attribute: track
// does, from the docs the draw read. The lines under the card print what track wrote.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="card"></p>
    <p class="muted">data-gad-state: <output id="attr"></output> · aria-busy: <output id="busy"></output></p>
    <p class="row"><button id="lock">The source locks todo 1</button> <button id="unlock">…unlocks it</button></p>
    <p class="row"><button id="act">Ann saves todo 2 (the source takes 0.7 s)</button></p>
    <p class="row"><button id="flux">Bo starts typing in todo 2</button> <button id="unflux">…stops</button></p>
    <p class="row"><button id="pause">The source cannot keep todo 2 live</button> <button id="resume">…can again</button></p>`;
  const $ = (selector) => stage.querySelector(selector);
  const world = make_world({
    kinds: [Todo],
    docs: [{ kind: 'todo', key: 't1', data: { name: 'Milk' } }, { kind: 'todo', key: 't2', data: { name: 'Bread' } }],
    actions: { todo: { async touch(_, tx) { await wait(700); tx.set(this, { touched: true }); } } },
  });
  const ann = world.tab('ann');
  const { source } = world;

  // The whole draw: two names. Nothing here looks at a state.
  const card = $('#card');
  const view = track(card, () => {
    const [one, two] = need(ann.store.doc('todo', 't1').data, ann.store.doc('todo', 't2').data);
    card.textContent = `${one.name}, ${two.name}`;
  });

  // Print the attributes whenever track changes them (track changes them without a redraw).
  const print = () => {
    $('#attr').textContent = card.getAttribute('data-gad-state') ?? '(none)';
    $('#busy').textContent = card.getAttribute('aria-busy') ?? '(none)';
  };
  const watch = new MutationObserver(print);
  watch.observe(card, { attributes: true });
  print();

  const commit = (key, change) => source.commit([{ kind: 'todo', key, ...change }]);
  $('#lock').onclick = () => commit('t1', { lock: { why: 'being audited' } });
  $('#unlock').onclick = () => commit('t1', { lock: null });
  const typing = (value) => { source.flux('todo', 't2', 'name', { value, actor: 'user:bo' }); source.commit_pending(); };
  $('#flux').onclick = () => typing('Brea');
  $('#unflux').onclick = () => typing(undefined);
  $('#pause').onclick = () => commit('t2', { not_live: { why: 'its database is away' } });
  $('#resume').onclick = () => commit('t2', { not_live: null });
  $('#act').onclick = () => ann.store.doc('todo', 't2').action('touch', {}, { queue: true }).catch(() => {});
  return () => { watch.disconnect(); view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep }) {
  const seen = [];
  const step = async (button, attr, busy = '(none)') => {
    if (button) click(button);
    await until(() => text('#attr') === attr && text('#busy') === busy, `${attr} after ${button ?? 'waiting'}`);
    seen.push(attr);
  };
  await until(() => text('#card') === 'Milk, Bread', 'the card drawn');
  await step(null, '(none)');
  await step('#lock', 'locked');
  await step('#act', 'updating', 'true');   // todo 2's job is a higher rung than todo 1's lock, and is busy
  await step(null, 'locked');
  await step('#flux', 'flux');              // so is its flux mark
  await step('#pause', 'stale');
  await step('#resume', 'flux');
  await step('#unflux', 'locked');
  await step('#unlock', '(none)');
  // One doc with a flux mark and a job is in state flux: watch the first 0.3 s of the 0.7 s job.
  await step('#flux', 'flux');
  click('#act');
  let in_flux = true;
  for (let i = 0; i < 30; i++) { await sleep(10); in_flux &&= text('#attr') === 'flux' && text('#busy') === '(none)'; }
  await step('#unflux', '(none)');          // once the job has ended too
  return { ok: seen.length === 11 && in_flux && text('#card') === 'Milk, Bread', seen, in_flux };
}
