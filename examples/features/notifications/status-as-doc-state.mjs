// Status: every doc has one state, derived from its facts. track writes the most urgent state of
// the docs a host drew on that host as data-gad-state, and aria-busy while it loads or updates.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="card"></p>
    <p class="muted">ann's doc.state: <output id="state"></output> · host attributes: <output id="attrs">none</output></p>
    <p class="muted">bo's doc.state: <output id="bo"></output></p>
    <div class="row">
      <button id="lock">The source locks / unlocks it</button>
      <button id="flux">Bo starts / stops editing the name</button>
      <button id="act">Ann toggles it on a slow hub</button>
      <button id="rename">Bo renames it</button>
      <button id="ack">Ann acknowledges</button>
    </div>`;
  const $ = (selector) => stage.querySelector(selector);
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk', done: false } }] });
  const ann = world.tab('ann');
  const bo = world.tab('bo');
  const todo = (tab) => tab.store.doc('todo', 't1');

  // Ann's card. The draw reads the doc; it sets no attribute itself.
  const host = $('#card');
  const view = track(host, () => {
    const [data] = need(todo(ann).data);
    host.textContent = `${data.done ? '☑' : '☐'} ${data.name}`;
    $('#state').textContent = todo(ann).state;
  });
  // Bo's tab has a state of its own for the same doc.
  const bo_view = track($('#bo'), () => { need(todo(bo).data); $('#bo').textContent = todo(bo).state; });

  // What track wrote on the host, shown as text.
  const watch = new MutationObserver(() => {
    const set = ['data-gad-state', 'aria-busy'].filter((name) => host.hasAttribute(name));
    $('#attrs').textContent = set.map((name) => `${name}="${host.getAttribute(name)}"`).join(' ') || 'none';
  });
  watch.observe(host, { attributes: true });

  // Each button plays one party. None of them touches the host.
  let locked = false;
  $('#lock').onclick = () => { locked = !locked; world.source.commit([{ kind: 'todo', key: 't1', lock: locked ? { why: 'being archived' } : null }]); };
  let editing = false;
  $('#flux').onclick = () => { editing = !editing; if (editing) bo.link.flux(todo(bo), { field: 'name', value: 'Buy oat milk' }); else bo.link.unflux(todo(bo), 'name'); };
  $('#act').onclick = () => {
    world.slow(400);   // 0.4 s each way: the job stays open long enough to see
    todo(ann).action('set', { done: !todo(ann).data.done }).finally(() => world.slow(0));
  };
  $('#rename').onclick = () => todo(bo).action('set', { name: todo(bo).data.name === 'Buy milk' ? 'Buy oat milk' : 'Buy milk' });
  $('#ack').onclick = () => todo(ann).acknowledge();

  return () => { view.disconnect(); bo_view.disconnect(); watch.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const see = () => `${text('#state')} / ${text('#attrs')}`;
  const seen = {};
  const step = async (name, button, want) => {
    if (button) click(button);
    seen[name] = await until(() => see() === want && text('#bo') !== '' && see(), `${name}: ${want}`).catch(() => see());
    return seen[name] === want;
  };
  const calm = () => until(() => text('#bo') === 'normal', 'bo normal');
  let ok = await step('start', null, 'normal / none');
  ok = await step('locked', '#lock', 'locked / data-gad-state="locked"') && ok;
  ok = await step('unlocked', '#lock', 'normal / none') && ok;
  ok = await step('flux', '#flux', 'flux / data-gad-state="flux"') && ok;
  ok = await step('flux over', '#flux', 'normal / none') && ok;
  await calm();
  ok = await step('updating', '#act', 'updating / data-gad-state="updating" aria-busy="true"') && ok;
  ok = await step('answered', null, 'normal / none') && text('#card') === '☑ Buy milk' && ok;
  await until(() => text('#bo') === 'changed', 'bo surprised by ann');   // bo did not make that change
  ok = await step('changed', '#rename', 'changed / none') && text('#card') === '☑ Buy oat milk' && ok;
  ok = await step('acknowledged', '#ack', 'normal / none') && ok;
  return { ok, seen };
}
