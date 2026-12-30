// Work that goes on after its action is answered. The source writes "queued" into the doc before it
// answers, and the end of the work is one commit, so a button that reads the doc shows the work from
// the press to its end: in every host, in another tab and after a reload.
import { Doc, can_act } from '../../../gad/doc.mjs';
import { need, track } from '../../../gad/track.mjs';
import { Refusal } from '../../../gad/hub.mjs';
import { make_world } from '../../lib/world.mjs';

class Report extends Doc { static kind = 'report'; }

const PUBLISH = 'Publish'; // the label of the job, by which the button finds its own

const actions = { report: {
  // Nothing is awaited before the write, so a second press finds the first one's.
  publish(params, tx) {
    if (this.data.publishing) throw new Refusal('denied', 'it is already being published');
    tx.set(this, { publishing: 'queued', failed: null });
  },
} };

// What the button shows and why it takes no press (`''` when it does), from the doc alone.
function publish_control(doc) {
  const { publishing, failed } = doc.data;
  const job = Object.values(doc.jobs).find(({ label }) => label === PUBLISH);
  const blocked = can_act(doc);
  if (publishing === 'running') return { text: 'Publishing…', reason: blocked || 'it is being published' };
  if (publishing === 'queued') return { text: 'Waiting to publish…', reason: blocked || 'it waits for its turn' };
  if (job) return { text: job.late ? 'Still sending…' : 'Sending…', reason: 'the request is on its way' };
  return { text: failed ? 'Publish again' : PUBLISH, reason: blocked };
}

// A list row or a detail: a host with a button and a line about the report. Returns its track handle.
function show_report(host, { store, press, drawn }) {
  const report = () => store.doc('report', 'r1');
  return track(host, () => {
    const doc = report();
    const [data] = need(doc.data);
    const { text, reason } = publish_control(doc);
    const outcome = data.failed ? `failed: ${data.failed}` : `times published: ${data.published}`;
    drawn.push(`${text} | ${outcome}`);
    if (!host.firstChild) {
      host.innerHTML = '<span class="value"></span> <button></button> <span class="muted"></span>';
      host.querySelector('button').onclick = () => { if (!publish_control(report()).reason) press(); };
    }
    host.querySelector('.value').textContent = data.name;
    host.querySelector('.muted').textContent = [outcome, reason].filter(Boolean).join(' · ');
    const button = host.querySelector('button');
    button.textContent = text;
    button.setAttribute('aria-disabled', String(reason !== '')); // it keeps the focus, unlike `disabled`
  });
}

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="run">The worker starts</button><button id="finish">The worker finishes</button>
      <button id="fail">The worker fails</button></div>
    <div class="row"><button id="both">Press in both tabs at once</button><button id="ask">Ask again without looking</button>
      <button id="reload">Reload the second tab</button></div>
    <div class="tabs">${['first', 'second'].map((name) => `
      <section class="tab" id="${name}"><h4>${name} tab</h4>
        <p class="list-row"></p><p class="detail"></p>
        <p class="muted">last answer here: <output>none</output></p></section>`).join('')}</div>`;
  const world = make_world({
    kinds: [Report],
    docs: [{ kind: 'report', key: 'r1', data: { name: 'Week 1', publishing: null, failed: null, published: 0 } }],
    actions,
  });
  const drawn = []; // what every host drew, in order, for the check
  stage.drawn = drawn;

  function open_tab(name) {
    const section = stage.querySelector(`#${name}`);
    const { store, link } = world.tab(name, { actor: 'user:ann' });
    const answer = (text) => { section.querySelector('output').textContent = text; };
    const press = () => {
      answer('sending…');
      store.doc('report', 'r1').action('publish', {}, { label: PUBLISH })
        .then(() => answer('accepted'), (refusal) => answer(`${refusal.class}: ${refusal.why}`));
    };
    const hosts = [...section.querySelectorAll('.list-row, .detail')];
    const views = hosts.map((host) => show_report(host, { store, press, drawn }));
    return {
      press,
      close() {
        for (const view of views) view.disconnect();
        for (const host of hosts) host.replaceChildren();
        link.stop();
        answer('none');
      },
    };
  }
  const first = open_tab('first');
  let second = open_tab('second');

  const report = () => world.source.view('report', 'r1').data;
  // The worker's commits. The end is one: the result comes and "under way" goes in the same change.
  const work = (from, patch) => () => {
    if (report().publishing === from) world.source.commit([{ kind: 'report', key: 'r1', patch: patch() }]);
  };
  const on = (id, fn) => { stage.querySelector(id).onclick = fn; };
  on('#run', work('queued', () => ({ publishing: 'running' })));
  on('#finish', work('running', () => ({ publishing: null, published: report().published + 1 })));
  on('#fail', work('running', () => ({ publishing: null, failed: 'the printer is out of paper' })));
  on('#both', () => { first.press(); second.press(); });
  on('#ask', () => second.press());
  on('#reload', () => { second.close(); second = open_tab('second'); });

  return () => { first.close(); second.close(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const everywhere = (label) => until(() => {
    const labels = texts('.tab button');
    return labels.length === 4 && labels.every((shown) => shown === label);
  }, `"${label}" in both hosts of both tabs`);
  const answered = (tab, answer) => until(() => text(`#${tab} output`) === answer, `${tab} tab: ${answer}`);
  // Each different thing drawn since the last call, in the order it first came.
  const drawn = () => [...new Set(stage.drawn.splice(0))].join(' > ');

  await everywhere('Publish');
  drawn();
  const saw = {};
  click('#first .list-row button');
  await answered('first', 'accepted');
  await everywhere('Waiting to publish…');
  saw.accepted = drawn();
  click('#first .detail button'); // the control itself takes no second press
  saw.pressable = stage.querySelector('.tab button[aria-disabled="false"]') !== null;
  click('#ask');
  await answered('second', 'denied: it is already being published');
  saw.ignored = text('#first output') === 'accepted';
  drawn();

  click('#run');
  await everywhere('Publishing…');
  drawn();
  click('#reload');
  await everywhere('Publishing…');
  saw.reloaded = drawn();
  click('#fail');
  await everywhere('Publish again');
  saw.failed = drawn();

  click('#both');
  await answered('first', 'accepted');
  await answered('second', 'denied: stale version');
  await everywhere('Waiting to publish…');
  click('#run');
  await everywhere('Publishing…');
  drawn();
  click('#finish');
  await everywhere('Publish');
  saw.finished = drawn();

  const ok = saw.accepted === 'Sending… | times published: 0 > Waiting to publish… | times published: 0'
    && !saw.pressable
    && saw.ignored
    && saw.reloaded === 'Publishing… | times published: 0'
    && saw.failed === 'Publish again | failed: the printer is out of paper'
    && saw.finished === 'Publish | times published: 1';
  return { ok, ...saw };
}
