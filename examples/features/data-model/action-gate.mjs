// Two gates on an action. In the page, can_act(doc) gives '' or the reason the action may not
// run now, and the button follows it. In the source, the kind's authorize handler is asked
// before every action, and its refusal comes back as class `denied`.
import { Doc, can_act } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Invoice extends Doc {
  static kind = 'invoice';
  // The kind's own rule: a reason, or ''.
  get kind_lock() { return this.data?.paid ? 'it is paid' : ''; }
}

export default function demo(stage) {
  stage.innerHTML = `
    <p class="row">
      <button id="lock">The source locks it</button><button id="unlock">The source unlocks it</button>
      <button id="pay">The source marks it paid</button><button id="unpay">… and unpaid</button>
    </p>
    <div class="tabs"></div>`;
  const world = make_world({
    kinds: [Invoice],
    docs: [{ kind: 'invoice', key: 'i1', data: { note: 'Seeds', notes: 0, paid: false } }],
    actions: { invoice: { annotate(params, tx) { tx.set(this, { notes: this.data.notes + 1 }); } } },
    // The source's gate. Only `true` allows; a string is the reason.
    authorize: { invoice: ({ actor }) => actor === 'user:ann' || 'only ann may annotate invoices' },
  });
  const change = (ch) => world.source.commit([{ kind: 'invoice', key: 'i1', ...ch }]);
  stage.querySelector('#lock').onclick = () => change({ lock: { why: 'the month is being closed' } });
  stage.querySelector('#unlock').onclick = () => change({ lock: null });
  stage.querySelector('#pay').onclick = () => change({ patch: { paid: true } });
  stage.querySelector('#unpay').onclick = () => change({ patch: { paid: false } });

  const views = ['ann', 'bo'].map((name) => {
    const { store } = world.tab(name);
    const tab = Object.assign(document.createElement('section'), { className: 'tab', id: name });
    tab.innerHTML = `<h4>${name}</h4><p class="what"></p>
      <p><button>Annotate</button> <span class="muted">can_act: "<output class="gate"></output>"</span></p>
      <p class="error" aria-live="polite"></p>`;
    stage.querySelector('.tabs').append(tab);
    const invoice = () => store.doc('invoice', 'i1');
    tab.querySelector('button').onclick = () => invoice().action('annotate').then(
      () => { tab.querySelector('.error').textContent = ''; },
      (refusal) => { tab.querySelector('.error').textContent = `${refusal.class}: ${refusal.why}`; });
    return track(tab, () => {
      const [data] = need(invoice().data);
      tab.querySelector('.what').textContent = `${data.note}, ${data.notes} notes${data.paid ? ', paid' : ''}`;
      const reason = can_act(invoice());            // read in the draw, so the button follows it
      tab.querySelector('button').disabled = Boolean(reason);
      tab.querySelector('.gate').textContent = reason;
    });
  });
  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const gates = () => `${text('#ann .gate')}|${text('#bo .gate')}`;
  const disabled = () => [...stage.querySelectorAll('.tab button')].map((button) => button.disabled).join();
  await until(() => text('#ann .what') === 'Seeds, 0 notes' && text('#bo .what') === 'Seeds, 0 notes', 'both tabs drawn');
  const saw = { open: [gates(), disabled()] };
  click('#lock');
  await until(() => gates() === 'the month is being closed|the month is being closed', 'the lock in both tabs');
  saw.locked = disabled();
  click('#unlock');
  await until(() => gates() === '|', 'the lock gone');
  click('#pay');
  await until(() => gates() === 'it is paid|it is paid', 'the kind rule in both tabs');
  saw.paid = disabled();
  click('#unpay');
  await until(() => gates() === '|' && disabled() === 'false,false', 'the kind rule passing');
  click('#bo button');
  saw.denied = await until(() => text('#bo .error'), "bo's refusal");
  saw.after_denied = text('#ann .what');
  click('#ann button');
  await until(() => text('#ann .what') === 'Seeds, 1 notes' && text('#bo .what') === 'Seeds, 1 notes', "ann's action in both tabs");
  const ok = saw.open.join() === '|,false,false' && saw.locked === 'true,true' && saw.paid === 'true,true'
    && saw.denied === 'denied: only ann may annotate invoices' && saw.after_denied === 'Seeds, 0 notes' && text('#ann .error') === '';
  return { ok, ...saw };
}
