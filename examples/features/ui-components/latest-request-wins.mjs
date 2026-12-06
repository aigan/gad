// A search box whose reads come back out of order: this "server" takes 500 ms for one letter,
// 250 ms for two and 40 ms for more. One doc holds the box's answer; request() reads it. No hub.
import { Doc, Store } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { request } from '../../../gad/request.mjs';

class Found extends Doc { static kind = 'ui-found'; }
const NAMES = ['Buy milk', 'Buy bread', 'Bury the hatchet', 'Call mom'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div class="row"><input id="q" type="search" aria-label="Search todos" placeholder="type b, u, r">
      <label><input id="latest" type="checkbox" checked> mode 'latest'</label></div>
    <p>results for <output id="for">nothing yet</output>: <output id="hits"></output></p>
    <p class="muted">reads started: <output id="started">0</output>, aborted: <output id="aborted">0</output></p>`;
  const $ = (id) => stage.querySelector(id);
  const store = new Store().register(Found);
  const answer = () => store.doc('ui-found', 'box');
  const count = (id) => { $(id).textContent = Number($(id).textContent) + 1; };

  // How the kind is read. `signal` aborts when a newer read took the doc over.
  const reader = request(Found, async (key, { signal }) => {
    const text = $('#q').value;
    count('#started');
    signal.addEventListener('abort', () => { count('#aborted'); log(`the read for "${text}" was aborted`); });
    await sleep(text.length === 1 ? 500 : text.length === 2 ? 250 : 40);
    log(`the answer for "${text}" arrived${signal.aborted ? ' and was ignored' : ''}`);
    return { text, names: NAMES.filter((name) => name.toLowerCase().startsWith(text.toLowerCase())) };
  });

  // The draw reads the doc. It cannot tell which read filled it, and need not.
  const view = track($('#hits'), (host) => {
    const found = answer().data;
    if (!found) return;
    $('#for').textContent = `"${found.text}"`;
    host.textContent = found.names.join(', ') || 'no todo';
  });

  // Each keystroke asks for a read. 'latest' starts it now and drops the one before. The default,
  // 'join', waits on the read already running and reads nothing more once the doc has an answer.
  $('#q').oninput = () => reader.read(answer(), { mode: $('#latest').checked ? 'latest' : 'join' });
  return () => { view.disconnect(); reader.cancel(answer()); };
}

export async function check(stage, { click, type, text, until, sleep: pause, lines }) {
  for (const typed of ['b', 'bu', 'bur']) {
    const from = Number(text('#started'));
    type('#q', typed);
    await until(() => Number(text('#started')) > from, `the read for ${typed} started`);   // a reader's pause between keys
  }
  await until(() => text('#for') === '"bur"', 'the answer for bur');
  await until(() => lines().filter((line) => line.endsWith('ignored')).length === 2, 'both late answers ignored');
  const latest = { for: text('#for'), hits: text('#hits'), started: text('#started'), aborted: text('#aborted') };

  click('#latest');   // now 'join'
  type('#q', 'c');
  await pause(700);   // longer than the slowest read: nothing was read
  const join = { for: text('#for'), started: text('#started') };
  const ok = latest.for === '"bur"' && latest.hits === 'Bury the hatchet' && latest.started === '3' && latest.aborted === '2'
    && join.for === '"bur"' && join.started === '3';
  return { ok, latest, join, log: lines() };
}
