// The cookbook's live search field around a plain input. The element owns the listbox, the
// keyboard and the busy mark; this page gives it a source function and hears what was chosen.
import '../../search-field/search-field.mjs';   // defines <example-search-field>

const NAMES = ['Buy milk', 'Buy bread', 'Bury the hatchet', 'Call mom'];

export default function demo(stage) {
  stage.innerHTML = `
    <example-search-field load-feedback-delay="150">
      <label>Find a todo <input type="search" placeholder="type b, then arrow down"></label>
    </example-search-field>
    <label><input id="slow" type="checkbox"> the source takes 0.5 s</label>
    <p class="muted">source calls: <output id="calls">0</output>, dropped: <output id="dropped">0</output>
      · input aria-busy: <output id="busy"></output></p>
    <p>search-commit: <output id="commit">none yet</output></p>`;
  const $ = (id) => stage.querySelector(id);
  const field = stage.querySelector('example-search-field');
  const input = field.querySelector('input');
  const count = (id) => { $(id).textContent = Number($(id).textContent) + 1; };

  // The source: called for each new text, it publishes the whole list of options for that text.
  // The element aborts `signal` when the text changed again, and takes no answer after that.
  field.source = (text, publish, signal) => {
    count('#calls');
    const answer = () => {
      if (signal.aborted) { count('#dropped'); return; }
      const names = NAMES.filter((name) => name.toLowerCase().startsWith(text.toLowerCase()));
      publish(names.map((name) => ({ id: name, label: name, value: name })));
    };
    if ($('#slow').checked) setTimeout(answer, 500); else answer();
  };

  // Enter or a click on an option. `option` is null when the text matches no option.
  field.addEventListener('search-commit', (event) => {
    const { text, option } = event.detail;
    $('#commit').textContent = `text "${text}", option ${option ? `"${option.value}"` : 'null'}`;
  });

  // The element marks the input busy once an answer is later than load-feedback-delay.
  const busy = new MutationObserver(() => { $('#busy').textContent = input.getAttribute('aria-busy'); });
  busy.observe(input, { attributeFilter: ['aria-busy'] });
  $('#busy').textContent = input.getAttribute('aria-busy');
  return () => busy.disconnect();
}

export async function check(stage, { click, type, text, texts, until }) {
  const input = stage.querySelector('example-search-field input');
  const key = (name) => input.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
  type(input, 'bu');
  key('ArrowDown');
  await until(() => texts('[role=option]').length === 3, 'three options listed');
  const listed = { options: texts('[role=option]'), expanded: input.getAttribute('aria-expanded'), value: input.value };
  key('ArrowDown');
  const stepped = { value: input.value, selected: text('[aria-selected=true]') };
  key('Enter');
  await until(() => text('#commit') !== 'none yet', 'the commit');
  const chosen = { commit: text('#commit'), expanded: input.getAttribute('aria-expanded') };

  click('#slow');
  type(input, '');     // cleared: an empty text asks the source nothing
  type(input, 'c');
  await until(() => text('#busy') === 'true', 'the input marked busy');
  type(input, 'ca');   // before the answer for "c": that answer is dropped
  key('ArrowDown');
  await until(() => texts('[role=option]').length === 1 && text('#busy') === 'false', 'the answer for ca');
  const slow = { options: texts('[role=option]'), calls: text('#calls'), dropped: text('#dropped') };
  await until(() => text('#dropped') === '1', 'the late answer for c dropped');
  key('Escape');
  const escaped = input.getAttribute('aria-expanded');
  type(input, '');
  type(input, 'zebra');
  key('Enter');
  await until(() => text('#commit').startsWith('text "zebra"'), 'the free text commit');
  const ok = listed.options.join('|') === 'Buy milk|Buy bread|Bury the hatchet' && listed.expanded === 'true' && listed.value === 'Buy milk'
    && stepped.value === 'Buy bread' && stepped.selected === 'Buy bread'
    && chosen.commit === 'text "bu", option "Buy bread"' && chosen.expanded === 'false'
    && slow.options.join('|') === 'Call mom' && slow.calls === '3' && text('#dropped') === '1' && escaped === 'false' && text('#commit') === 'text "zebra", option null';
  return { ok, listed, stepped, chosen, slow, escaped, last: text('#commit') };
}
