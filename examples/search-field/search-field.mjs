// @tt-about input-list-box
// A cookbook example to copy into an application. `<example-search-field>` wraps a labelled
// text input and shows a listbox of suggestions under it, chosen with the arrow keys and Enter
// and closed with Escape. Its source is any function that publishes the options for a text, so
// it needs no Gad. guide/features/ui-components.html#live-search-field shows it running.
const DEFAULT_LOAD_FEEDBACK_DELAY = 300;
const MAX_TIMER_DELAY = 2_147_483_647;
let nextId = 0;
const domId = () => `example-search-${++nextId}`;

// Only what shows the list under the input; the page styles the rest.
const sheet = new CSSStyleSheet();
sheet.replaceSync(`
example-search-field { position: relative; display: inline-block; }
example-search-field > [role="listbox"] {
  position: absolute; z-index: 1; inset-inline: 0; inset-block-start: 100%;
  max-block-size: 16rem; overflow: auto; margin: 0; padding: 0; list-style: none;
  background: Canvas; border: 1px solid GrayText;
}
example-search-field [aria-selected="true"] { background: Highlight; color: HighlightText; }
example-search-field [aria-disabled="true"] { color: GrayText; }
`);

/**
 * Wrap a labelled text or search input. Assign source(text, publish, signal, pending)
 * and publish complete snapshots of {id, label, value} strings for that text.
 * Call pending() while refreshing a published snapshot. Abort releases the source.
 * Listen for search-commit with {text, option}; option is null for free text.
 * Setting open shows or dismisses the list.
 */
export class SearchField extends HTMLElement {
  #input;
  #list;
  #children;
  #listeners;
  #source;
  #request;
  #loadFeedback;
  #feedbackDismissed;
  #text = '';
  #options = new Map();
  #ready = false;
  #enterPending = false;
  #pointing = false;
  #pressedId = null;
  #active = null;
  #inlineId = null;
  #mayComplete = false;

  get source() { return this.#source; }
  set source(fn) {
    if (fn === this.#source) return;
    this.#source = fn;
    if (this.#input) this.#start(this.#text);
  }

  get open() { return Boolean(this.#list && !this.#list.hidden); }
  set open(show) {
    if (!this.#input) return;
    if (show && !this.#editable()) return;
    this.#feedbackDismissed = !show;
    this.#updateBusyFeedback();
    if (Boolean(show) === this.open) return;
    if (!show) {
      this.#clearPreview();
      this.#pointing = false;
      this.#pressedId = null;
      this.#enterPending = false;
    }
    this.#list.hidden = !show;
    this.#input.setAttribute('aria-expanded', String(Boolean(show)));
    this.#draw();
  }

  focus(options) { this.#input?.focus(options); }

  connectedCallback() {
    const root = this.getRootNode();
    if (!root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
    const connect = () => {
      const input = this.querySelector('input[type="search"], input[type="text"], input:not([type])');
      if (!input) return;
      this.#children?.disconnect();
      this.#input = input;
      this.#list = this.ownerDocument.createElement('ul');
      this.#list.id = domId();
      this.#list.hidden = true;
      this.#list.setAttribute('role', 'listbox');
      const labelledBy = input.getAttribute('aria-labelledby');
      if (labelledBy) this.#list.setAttribute('aria-labelledby', labelledBy);
      else this.#list.setAttribute('aria-label', input.getAttribute('aria-label') || input.labels?.[0]?.textContent.trim() || 'Suggestions');
      this.append(this.#list);
      input.setAttribute('role', 'combobox');
      input.setAttribute('aria-expanded', 'false');
      input.setAttribute('aria-controls', this.#list.id);
      this.#listeners = new AbortController();
      const on = (target, type, listener) => target.addEventListener(type, listener, { signal: this.#listeners.signal });
      on(input, 'input', (event) => {
        this.#mayComplete = !event.isComposing && !event.inputType?.startsWith('delete');
        if (input.value !== this.#text) this.#start(input.value);
        else {
          this.#active = this.#inlineId = null;
          this.#draw();
        }
      });
      on(input, 'beforeinput', () => {
        // Edit from the typed text when stepping through rows. A selected inline
        // suffix can be replaced by the native editor, including for paste/IME.
        if (this.#active !== null) this.#clearPreview();
      });
      on(input, 'click', () => { this.open = true; });
      on(input, 'keydown', (event) => this.#key(event));
      on(input, 'blur', () => { this.#enterPending = false; this.open = false; });
      on(this.#list, 'pointerover', () => { this.#pointing = true; });
      on(this.#list, 'pointerleave', () => { this.#pointing = false; this.#draw(); });
      on(this.#list, 'pointerdown', (event) => {
        this.#pressedId = event.target.closest('[role="option"]')?.dataset.key ?? null;
      });
      on(this.#list, 'pointercancel', () => { this.#pressedId = null; });
      on(this.#list, 'mousedown', (event) => { if (event.button === 0) event.preventDefault(); });
      on(this.#list, 'click', (event) => {
        const id = event.target.closest('[role="option"]')?.dataset.key;
        const sameTarget = this.#pressedId === null || id === this.#pressedId;
        this.#pressedId = null;
        if (this.open && sameTarget && this.#options.has(id)) this.#commit(this.#options.get(id));
      });
      on(input.getRootNode(), 'reset', (event) => {
        if (event.target !== input.form) return;
        queueMicrotask(() => {
          if (this.#input !== input || event.defaultPrevented) return;
          const value = input.value;
          this.open = false;
          this.#start(value);
        });
      });
      this.#start(input.value);
    };
    this.#children = new MutationObserver(connect);
    this.#children.observe(this, { childList: true, subtree: true });
    connect();
  }

  disconnectedCallback() {
    this.#children?.disconnect();
    this.#listeners?.abort();
    if (this.#input) this.#clearBusyFeedback();
    this.open = false;
    this.#request?.abort();
    this.#options.clear();
    this.#list?.remove();
    this.#input = this.#list = null;
  }

  #editable() { return !this.#input.matches(':disabled') && !this.#input.readOnly; }

  #updateBusyFeedback() {
    const busy = String(this.#loadFeedback?.elapsed === true && !this.#feedbackDismissed);
    if (this.#input.getAttribute('aria-busy') !== busy) this.#input.setAttribute('aria-busy', busy);
  }

  #clearBusyFeedback() {
    clearTimeout(this.#loadFeedback?.timer);
    this.#loadFeedback = undefined;
    this.#updateBusyFeedback();
  }

  #startBusyFeedback() {
    if (this.#loadFeedback) return;
    const delay = Number(this.getAttribute('load-feedback-delay')?.trim() || DEFAULT_LOAD_FEEDBACK_DELAY);
    const validDelay = Number.isInteger(delay) && delay >= 0 && delay <= MAX_TIMER_DELAY;
    const feedback = { elapsed: false };
    feedback.timer = setTimeout(() => {
      feedback.elapsed = true;
      this.#updateBusyFeedback();
    }, validDelay ? delay : DEFAULT_LOAD_FEEDBACK_DELAY);
    this.#loadFeedback = feedback;
  }

  #start(text) {
    this.#feedbackDismissed = false;
    this.#clearBusyFeedback();
    this.#request?.abort();
    this.#request = null;
    this.#active = this.#inlineId = null;
    this.#enterPending = this.#pointing = false;
    this.#text = text;
    this.#input.value = text;
    this.#options.clear();
    this.#ready = !text || !this.#source;
    this.#input.setAttribute('aria-autocomplete', this.hasAttribute('inline') ? 'both' : 'list');
    this.#draw();
    if (this.#ready) return;
    const request = new AbortController();
    this.#request = request;
    const pending = () => {
      if (!request.signal.aborted) this.#startBusyFeedback();
    };
    pending();
    this.#source(text, (options) => {
      if (request.signal.aborted) return;
      this.#options = new Map(options.map((option) => [option.id, option]));
      this.#ready = true;
      this.#clearBusyFeedback();
      this.#draw();
      if (this.#enterPending) this.#submit();
    }, request.signal, pending);
  }

  #clearPreview() {
    if (this.#active !== null || this.#inlineId !== null) this.#input.value = this.#text;
    this.#active = this.#inlineId = null;
    this.#mayComplete = false;
  }

  #key(event) {
    if (event.isComposing || event.defaultPrevented || !this.#editable()) return;
    const input = this.#input;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp':
        this.open = true;
        if (!event.altKey) this.#step(event.key === 'ArrowDown' ? 1 : -1);
        break;
      case 'Enter':
        this.#submit();
        break;
      case 'Escape':
        this.#enterPending = false;
        if (this.open) this.open = false;
        else if (!this.#text) return;
        else if (input.selectionStart !== 0 || input.selectionEnd !== this.#text.length) input.select();
        else {
          input.value = '';
          input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        }
        break;
      case 'ArrowRight':
        if (this.#inlineId !== null && input.selectionEnd === input.value.length) {
          input.setSelectionRange(input.value.length, input.value.length);
          input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          break;
        }
        return;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  #step(direction) {
    const rows = [...this.#list.children];
    const from = rows.findIndex((row) => row.dataset.key === this.#active);
    let i = from === -1 && direction < 0 ? rows.length : from;
    for (i += direction; i >= 0 && i < rows.length; i += direction) {
      const option = this.#options.get(rows[i].dataset.key);
      if (!option) continue;
      this.#active = option.id;
      this.#inlineId = null;
      this.#mayComplete = false;
      this.#input.value = option.value;
      this.#draw();
      rows[i].scrollIntoView({ block: 'nearest' });
      return;
    }
    this.#clearPreview();
    this.#draw();
  }

  #submit() {
    this.#enterPending = !this.#ready;
    if (!this.#ready) return;
    const id = this.#active ?? this.#inlineId;
    if (id !== null) {
      const option = this.#options.get(id);
      if (option) this.#commit(option);
      return;
    }
    const text = this.#text.toLowerCase();
    const exact = [...this.#options.values()].filter((option) => option.value.toLowerCase() === text);
    this.#commit(exact.length === 1 ? exact[0] : null);
  }

  #commit(option) {
    if (!this.#editable()) return;
    const detail = { text: this.#text, option };
    this.open = false;
    this.dispatchEvent(new CustomEvent('search-commit', { detail, bubbles: true, composed: true }));
  }

  #complete() {
    const input = this.#input;
    if (this.#enterPending || !this.hasAttribute('inline') || !this.#mayComplete || !input.matches(':focus') || this.#pointing || this.#active !== null) return;
    if (this.#inlineId !== null) return;
    if (input.selectionStart !== this.#text.length || input.selectionEnd !== this.#text.length) return;
    const first = this.#options.values().next().value;
    if (!first || first.value.length <= this.#text.length || !first.value.toLowerCase().startsWith(this.#text.toLowerCase())) return;
    this.#inlineId = first.id;
    input.value = this.#text + first.value.slice(this.#text.length);
    input.setSelectionRange(this.#text.length, input.value.length);
  }

  #draw() {
    const list = this.#list;
    if (!this.open) {
      list.replaceChildren();
      this.#input.removeAttribute('aria-activedescendant');
      return;
    }
    if (this.#inlineId !== null) {
      const value = this.#options.get(this.#inlineId)?.value;
      if (!value || !value.toLowerCase().startsWith(this.#text.toLowerCase()) || value.length <= this.#text.length) {
        this.#clearPreview();
      } else {
        const preview = this.#text + value.slice(this.#text.length);
        if (this.#input.value !== preview) {
          this.#input.value = preview;
          this.#input.setSelectionRange(this.#text.length, preview.length);
        }
      }
    }
    if (this.#active !== null) this.#input.value = this.#options.get(this.#active)?.value ?? this.#text;
    this.#complete();
    // Keep actual nodes and positions under a pointer or keyboard hold. A
    // departed option stays visibly disabled until the hold ends.
    if (!this.#pointing && this.#active === null) {
      const existing = new Map([...list.children].map((row) => [row.dataset.key, row]));
      let index = 0;
      for (const id of this.#options.keys()) {
        let row = existing.get(id);
        if (!row) {
          row = this.ownerDocument.createElement('li');
          row.setAttribute('role', 'option');
          row.id = domId();
          row.dataset.key = id;
        }
        existing.delete(id);
        if (list.children[index] !== row) list.insertBefore(row, list.children[index] ?? null);
        index++;
      }
      for (const row of existing.values()) row.remove();
    }
    this.#input.removeAttribute('aria-activedescendant');
    for (const row of list.children) {
      const id = row.dataset.key;
      const option = this.#options.get(id);
      if (option && row.textContent !== option.label) row.textContent = option.label;
      row.setAttribute('aria-disabled', String(!option));
      const selected = id === (this.#active ?? this.#inlineId);
      row.setAttribute('aria-selected', String(selected));
      if (selected) this.#input.setAttribute('aria-activedescendant', row.id);
    }
  }
}

customElements.define('example-search-field', SearchField);
