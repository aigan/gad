import '../examples/search-field/search-field.mjs';
import { Collection, collection_view } from '../gad/collection.mjs';
import { Store } from '../gad/store.mjs';
import { detached } from '../gad/engine.mjs';

class Matches extends Collection { static kind = 'matches'; }

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const option = (key) => ({ id: key, label: key, value: key });

function equal(actual, expected, what) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function fixture(text) {
  const field = document.querySelector('#fixture').content.firstElementChild.cloneNode(true);
  const input = field.querySelector('input');
  const store = new Store().register(Matches);
  const requests = [];
  const commits = [];
  input.value = text;
  field.addEventListener('search-commit', ({ detail }) => commits.push(detail));
  document.querySelector('form').append(field);
  field.source = (query, publish, signal) => {
    const view = collection_view(store, Matches, [query], { push_members: false });
    const watch = detached(() => {
      const shown = view.combined();
      if (shown) publish(shown.rows.filter((row) => row.tag !== 'removed').map((row) => option(row.key)));
    });
    signal.addEventListener('abort', () => {
      watch.dispose();
      view.dispose();
    }, { once: true });
    requests.push({ query, publish, signal });
  };
  function key(name, options) {
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...options }));
  }
  function type(value, inputType = 'insertFromPaste') {
    input.value = value;
    input.dispatchEvent(new window.InputEvent('input', { inputType, bubbles: true }));
  }
  async function answer(query, keys) {
    store.apply(store.peek(Matches, query), { data: {}, members: keys.map((key) => ({ kind: 'file', key })) });
    await tick();
  }
  const rows = () => [...field.querySelectorAll('[role="option"]')];
  const open = () => key('ArrowDown', { altKey: true });
  const close = () => key('Escape');
  return { field, input, requests, commits, key, type, answer, rows, open, close };
}

function commit(f, text, id) {
  equal(f.commits.length, 1, 'number of commits');
  const detail = f.commits.shift();
  equal(detail.text, text, 'committed query');
  equal(detail.option === null ? null : detail.option?.id, id, 'committed option');
}

function feedback_clock(f) {
  const { setTimeout, clearTimeout } = window;
  const timers = new Map();
  let now = 0;
  let nextId = 0;
  const advance = (ms) => {
    now += ms;
    for (const [id, { due, callback }] of timers) {
      if (due > now) continue;
      timers.delete(id);
      callback();
    }
  };
  const busy = (expected, what) => equal(f.input.getAttribute('aria-busy'), String(expected), what);
  const subscribe = (text, publish, signal, pending) => {
    f.requests.push({ query: text, publish, signal, pending });
    if (text === 'cached') publish([]);
  };
  const latest = () => f.requests.at(-1);
  f.type('');
  f.field.source = subscribe;
  window.setTimeout = (callback, delay) => {
    timers.set(++nextId, { due: now + delay, callback });
    return nextId;
  };
  window.clearTimeout = (id) => { timers.delete(id); };
  const restore = () => {
    f.field.remove();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
  };
  return { advance, busy, latest, restore };
}

function busy_feedback_delay(f) {
  const { advance, busy, latest, restore } = feedback_clock(f);
  const mutations = new MutationObserver(() => {});
  try {
    f.type('default');
    advance(299);
    busy(false, 'before the default delay');
    advance(1);
    busy(true, 'after the default delay, with the list still closed');
    latest().publish([]);
    busy(false, 'an empty answer ends busy feedback');

    f.field.setAttribute('load-feedback-delay', '80');
    f.type('old');
    const old = latest();
    advance(79);
    busy(false, 'before the configured delay');
    f.type('new');
    equal(old.signal.aborted, true, 'new text aborts the previous query');
    advance(1);
    busy(false, 'the superseded deadline has no effect');
    old.publish([]);
    advance(79);
    busy(true, 'the current query reaches its own deadline');
    f.type('');
    busy(false, 'clearing text ends visible feedback');

    mutations.observe(f.input, { attributeFilter: ['aria-busy'], attributeOldValue: true });
    f.type('cached');
    f.type('fast');
    advance(79);
    latest().publish([]);
    advance(1);
    busy(false, 'synchronous and fast publications cancel feedback');
    equal(mutations.takeRecords().some(({ oldValue }) => oldValue === 'true'), false, 'quick answers never set busy');

    f.type('clear');
    f.type('');
    advance(80);
    busy(false, 'clearing text cancels pending feedback');
    f.open();
    f.type('close');
    const dismissed = latest();
    advance(30);
    f.close();
    advance(30);
    f.field.open = true;
    advance(19);
    busy(false, 'reopening before the deadline waits for the remaining delay');
    advance(1);
    busy(true, 'the first read reaches its original deadline after reopening');
    f.close();
    busy(false, 'Escape hides visible first-read feedback');
    f.input.focus();
    f.input.blur();
    busy(false, 'blur while the suggestions are closed keeps feedback hidden');
    f.input.click();
    busy(true, 'clicking to reopen restores overdue first-read feedback');
    f.close();
    f.key('ArrowDown');
    busy(true, 'ArrowDown restores overdue first-read feedback');
    f.close();
    equal(dismissed.signal.aborted, false, 'the dismissed source stays live');
    f.key('Enter');
    dismissed.publish([option('close')]);
    commit(f, 'close', 'close');
    f.open();
    busy(false, 'reopening after publication has no busy feedback');

    f.field.setAttribute('load-feedback-delay', '0');
    f.open();
    f.type('zero-delay');
    busy(false, 'zero waits for the next timer turn');
    advance(0);
    busy(true, 'the zero-delay timer can show feedback');
    f.close();
    busy(false, 'closing the suggestions clears visible feedback');
    f.type('disconnect');
    const removed = latest();
    const parent = f.field.parentElement;
    f.field.remove();
    advance(0);
    busy(false, 'disconnect cancels pending feedback');
    equal(removed.signal.aborted, true, 'disconnect aborts the query');
    f.field.setAttribute('load-feedback-delay', '-1');
    parent.append(f.field);
    removed.publish([]);
    advance(299);
    busy(false, 'an invalid delay falls back to the default on reconnect');
    advance(1);
    busy(true, 'a disconnected publication has no effect on the new query');
  } finally {
    mutations.disconnect();
    restore();
  }
}

function busy_feedback_after_dismissal(f) {
  const { advance, busy, latest, restore } = feedback_clock(f);
  const originalSource = f.field.source;
  const replacements = [
    { start: () => f.type('new query'), query: 'new query' },
    { start: () => { f.field.source = (...args) => originalSource(...args); }, query: 'old query' },
  ];
  try {
    f.field.setAttribute('load-feedback-delay', '80');
    for (const { start, query } of replacements) {
      f.open();
      f.type('old query');
      const dismissed = latest();
      advance(40);
      f.close();
      start();
      equal(dismissed.signal.aborted, true, 'the replacement aborts the dismissed read');
      equal(latest().query, query, 'the replacement starts reading the current text');
      advance(40);
      busy(false, 'the dismissed read’s deadline has no effect');
      dismissed.publish([]);
      advance(39);
      busy(false, 'the replacement waits for its own delay');
      advance(1);
      equal(f.field.open, false, 'the replacement keeps suggestions closed');
      busy(true, 'the replacement shows feedback at its own deadline while closed');
      f.open();
      equal(f.field.open, true, 'opening shows the suggestions');
      busy(true, 'opening keeps the pending replacement busy');
      latest().publish([option(query)]);
      busy(false, 'publication clears the replacement feedback');
    }
  } finally {
    restore();
  }
}

function refresh_feedback_delay(f) {
  const { advance, busy, latest, restore } = feedback_clock(f);
  const labels = () => f.rows().map((row) => row.textContent);
  try {
    f.field.setAttribute('load-feedback-delay', '80');
    f.open();
    f.type('refresh');
    const source = latest();
    source.publish([option('original')]);
    source.pending();
    advance(79);
    busy(false, 'a brief refresh stays quiet');
    equal(labels(), ['original'], 'the last snapshot stays visible during refresh');
    source.publish([option('fast refresh')]);
    advance(1);
    busy(false, 'a fast refresh cancels the feedback');
    equal(labels(), ['fast refresh'], 'a fast refresh replaces the snapshot');

    source.pending();
    advance(40);
    source.pending();
    f.close();
    advance(40);
    busy(false, 'a dismissed refresh stays quiet past its deadline');
    f.field.open = true;
    busy(true, 'reopening restores overdue feedback even after another pending signal');
    equal(labels(), ['fast refresh'], 'reopening shows the last complete snapshot');
    f.field.open = false;
    busy(false, 'programmatic dismissal hides visible refresh feedback');
    f.open();
    busy(true, 'reopening restores the same refresh feedback');
    source.publish([option('slow refresh')]);
    busy(false, 'a complete refresh clears visible feedback');
    equal(labels(), ['slow refresh'], 'the slow refresh supplies the new snapshot');

    source.pending();
    advance(79);
    f.type('replacement');
    const replacement = latest();
    equal(source.signal.aborted, true, 'query replacement aborts a pending refresh');
    advance(1);
    busy(false, 'the previous refresh deadline has no effect after replacement');
    replacement.publish([option('replacement')]);
    source.pending();
    source.publish([option('aborted')]);
    advance(80);
    busy(false, 'an aborted source cannot restart feedback');
    equal(labels(), ['replacement'], 'an aborted source cannot replace the options');

    replacement.pending();
    advance(80);
    busy(true, 'the replacement source can signal a refresh');
    f.type('');
    busy(false, 'clearing text clears visible refresh feedback');
    equal(replacement.signal.aborted, true, 'clearing text aborts the refresh source');

    f.type('disconnect refresh');
    const removed = latest();
    removed.publish([]);
    removed.pending();
    f.field.remove();
    equal(removed.signal.aborted, true, 'disconnect aborts a pending refresh');
    removed.pending();
    advance(80);
    busy(false, 'disconnect cancels refresh feedback and blocks late pending signals');
  } finally {
    restore();
  }
}

async function live_while_closed(f) {
  const text = 'foo.md';
  equal(f.field.open, false, 'before first opening');
  equal(f.requests.map((request) => request.query), [text], 'initial subscription');
  await f.answer(text, ['foo.md.backup']);
  equal(f.field.open, false, 'first answer');
  await f.answer(text, ['foo.md', 'foo.md.backup']);
  f.key('Enter');
  commit(f, text, 'foo.md');
  await f.answer(text, ['foo.md.backup']);
  f.key('Enter');
  commit(f, text, null);
  equal(f.field.open, false, 'live additions and removals before first opening');
  f.open();
  equal(f.rows().map((row) => row.textContent), ['foo.md.backup'], 'initial options');
  f.close();

  await f.answer(text, ['foo.md.backup', 'FOO.md']);
  equal(f.field.open, false, 'exact match appeared after dismissal');
  f.key('Enter');
  commit(f, text, 'FOO.md');
  f.open();
  equal(f.rows().map((row) => row.textContent), ['foo.md.backup', 'FOO.md'], 'reopened additions');
  f.close();
  await f.answer(text, ['foo.md.backup']);
  equal(f.field.open, false, 'exact match disappeared after dismissal');
  f.key('Enter');
  commit(f, text, null);
  f.open();
  equal(f.rows().map((row) => row.textContent), ['foo.md.backup'], 'reopened removals');
}

async function first_answer_and_stale_reply(f) {
  const first = f.requests.at(-1);
  f.key('Enter');
  equal(f.commits.length, 0, 'Enter before first answer');
  f.type('next');
  equal(first.signal.aborted, true, 'old subscription stopped');
  f.key('Enter');
  first.publish([option('foo.md')]);
  equal(f.commits.length, 0, 'late first answer and superseded Enter');
  await f.answer('next', ['next']);
  commit(f, 'next', 'next');
  first.publish([option('stale')]);
  f.open();
  equal(f.rows().map((row) => row.textContent), ['next'], 'late update after current answer');
  f.type('missing');
  f.key('Enter');
  await f.answer('missing', []);
  commit(f, 'missing', null);
  await f.answer('cached', ['cached']);
  f.type('cached');
  f.key('Enter');
  commit(f, 'cached', 'cached');
}

async function replace_source_and_reconnect(f) {
  const first = f.requests[0];
  f.key('Enter');
  f.type('other');
  f.type(first.query);
  f.key('Enter');
  first.publish([option(first.query)]);
  equal(f.commits.length, 0, 'returning to previous text starts a fresh request');
  const subscribe = f.field.source;
  const abandoned = f.requests.at(-1);
  f.field.source = (...args) => subscribe(...args);
  equal(abandoned.signal.aborted, true, 'replacement source aborts pending query');
  abandoned.publish([]);
  equal(f.commits.length, 0, 'replacing the source cancels pending Enter');
  const beforeRemoval = f.requests.at(-1);
  const parent = f.field.parentElement;
  f.field.remove();
  equal(beforeRemoval.signal.aborted, true, 'detaching aborts the replacement source');
  parent.append(f.field);
  f.key('Enter');
  beforeRemoval.publish([]);
  equal(f.commits.length, 0, 'detached source cannot answer the reconnected field');
  await f.answer(first.query, [first.query]);
  commit(f, first.query, first.query);
}

async function keyboard_hold(f) {
  await f.answer('foo.md', ['first', 'second']);
  f.open();
  f.key('ArrowDown');
  const active = () => document.getElementById(f.input.getAttribute('aria-activedescendant'))?.textContent;
  equal(active(), 'first', 'arrow selection');
  equal(f.input.value, 'first', 'arrow previews its value');
  await f.answer('foo.md', ['second', 'third', 'first']);
  equal(active(), 'first', 'arrow selection after reorder');
  equal(f.input.value, 'first', 'arrow preview after reorder');
  equal(f.requests.map((request) => request.query), ['foo.md'], 'source query during preview');
  f.key('Enter');
  commit(f, 'foo.md', 'first');
}

async function removed_keyboard_selection(f) {
  await f.answer('foo.md', ['first', 'second']);
  f.open();
  f.key('ArrowDown');
  await f.answer('foo.md', ['second']);
  equal(f.rows()[0].getAttribute('aria-disabled'), 'true', 'removed highlighted row stays disabled');
  f.key('Enter');
  equal(f.commits.filter(({ option }) => option !== null).length, 0, 'removed keyboard selection');
}

async function progressive_escape(f) {
  f.input.focus();
  await f.answer('foo.md', ['foo.md.backup']);
  f.open();
  f.key('ArrowDown');
  f.close();
  equal(f.field.open, false, 'Escape dismisses options');
  equal(f.input.value, 'foo.md', 'Escape restores the query');
  f.close();
  equal([f.input.selectionStart, f.input.selectionEnd], [0, 6], 'second Escape selects the query');
  f.close();
  equal(f.input.value, '', 'third Escape clears the query');
  equal(f.commits.length, 0, 'Escape commits');
}

async function inline_completion(f) {
  f.field.setAttribute('inline', '');
  await f.answer('foo.md', ['foo.md.bak']);
  equal(f.input.value, 'foo.md', 'closed input without focus');
  f.input.focus();
  f.type('foo', 'insertText');
  f.open();
  await f.answer('foo', ['foobar', 'football']);
  equal([f.input.value, f.input.selectionStart, f.input.selectionEnd], ['foobar', 3, 6], 'inline suffix');
  f.close();
  equal(f.input.value, 'foo', 'dismissing the selected suffix');

  f.type('bar', 'insertText');
  f.open();
  await f.answer('bar', ['barn']);
  f.key('Enter');
  commit(f, 'bar', 'barn');

  f.type('del', 'insertText');
  f.open();
  await f.answer('del', ['delayed']);
  equal(f.input.value, 'delayed', 'completion before Backspace');
  // Scripted key events have no native editor default. Deliver beforeinput
  // and ask Chrome's editor to delete its current selection as Backspace would.
  const before = new window.InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true });
  if (f.input.dispatchEvent(before)) document.execCommand('delete');
  equal(f.input.value, 'del', 'Backspace removes just the selected suffix');
  equal(f.requests.at(-1).query, 'del', 'query after deleting the completion');
}

async function native_input(f) {
  f.input.required = true;
  f.type('');
  equal(f.input.validity.valueMissing, true, 'required empty input');
  equal(f.input.form.checkValidity(), false, 'native form validation');
  f.type('pasted');
  equal(f.input.form.checkValidity(), true, 'native validation after paste');
  equal(new window.FormData(f.input.form).get('file'), 'pasted', 'form value after paste');
  equal(f.requests.at(-1).query, 'pasted', 'paste starts a query without a keydown');
}

async function enter_before_inline_answer(f) {
  f.field.setAttribute('inline', '');
  f.input.focus();
  for (const [query, matches, choice] of [
    ['cat', ['catalog', 'cat'], 'cat'],
    ['dog', ['dogwood'], null],
  ]) {
    f.type(query, 'insertText');
    f.open();
    f.key('Enter');
    equal(f.commits.length, 0, 'Enter waits with no visible completion');
    await f.answer(query, matches);
    commit(f, query, choice);
  }
}

async function renamed_inline_option(f) {
  f.field.setAttribute('inline', '');
  f.input.focus();
  f.type('do', 'insertText');
  f.open();
  const { publish } = f.requests.at(-1);
  const rename = (value) => publish([{ id: 'file1', label: value, value }]);
  rename('door');
  equal(f.input.value, 'door', 'initial value for the stable ID');
  rename('dorm');
  equal(['do', 'dorm'].includes(f.input.value), true, 'new suffix or typed text after a rename');
  if (f.input.value === 'dorm') {
    equal([f.input.selectionStart, f.input.selectionEnd], [2, 4], 'replacement suffix selected');
  }
  rename('floor');
  equal(f.input.value, 'do', 'completion that no longer matches is revoked');
  f.key('Enter');
  commit(f, 'do', null);
}

async function composition(f) {
  f.field.setAttribute('inline', '');
  f.input.focus();
  f.open();
  f.input.value = 'に';
  f.input.dispatchEvent(new window.InputEvent('input', {
    inputType: 'insertCompositionText', data: 'に', bubbles: true, isComposing: true,
  }));
  f.key('Enter', { isComposing: true });
  await f.answer('に', ['にほん', 'に']);
  equal(f.input.value, 'に', 'live results preserve the composition');
  equal(f.commits.length, 0, 'composition Enter before first answer');
  f.key('Enter', { isComposing: true });
  equal(f.commits.length, 0, 'composition Enter with a ready answer');
  f.key('Enter');
  commit(f, 'に', 'に');
}

async function pointer_gesture(f, next) {
  await f.answer('foo.md', ['first', 'second']);
  f.open();
  const target = f.rows()[0];
  const box = target.getBoundingClientRect();
  const point = { clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
  function pointer(node, event, buttons) {
    node.dispatchEvent(new window.PointerEvent(event, { bubbles: true, cancelable: true, pointerId: 1,
      pointerType: 'mouse', isPrimary: true, button: 0, buttons, ...point }));
  }
  pointer(target, 'pointerover', 0);
  pointer(target, 'pointerdown', 1);
  await f.answer('foo.md', next);
  if (!next.includes('first')) equal(target.getAttribute('aria-disabled'), 'true', 'removed pointer target stays disabled');
  const under_pointer = document.elementFromPoint(point.clientX, point.clientY);
  pointer(under_pointer, 'pointerup', 0);
  pointer(under_pointer, 'click', 0);
}

async function pointer_hold(f) {
  await pointer_gesture(f, ['second', 'first']);
  commit(f, 'foo.md', 'first');
}

async function removed_pointer_selection(f) {
  await pointer_gesture(f, ['second']);
  equal(f.commits.filter(({ option }) => option !== null).length, 0, 'removed pointer selection');
}

const results = {};
for (const run of [busy_feedback_delay, busy_feedback_after_dismissal, refresh_feedback_delay,
  live_while_closed, first_answer_and_stale_reply, replace_source_and_reconnect, keyboard_hold, removed_keyboard_selection,
  progressive_escape, inline_completion, native_input, enter_before_inline_answer, renamed_inline_option,
  composition, pointer_hold, removed_pointer_selection]) {
  const f = fixture('foo.md');
  try {
    await tick();
    await run(f);
    f.field.remove();
    equal(f.requests.every((request) => request.signal.aborted), true, 'disconnect releases all queries');
    results[run.name] = 'pass';
  } catch (error) {
    results[run.name] = String(error.stack ?? error);
  } finally {
    f.field.remove();
  }
}
document.querySelector('#result').textContent = JSON.stringify(results, null, 2);
document.body.dataset.smoke = Object.values(results).every((value) => value === 'pass') ? 'pass' : 'fail';
