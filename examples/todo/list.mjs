// A todo list whose entry row is a tentative doc: the tentative way to add, beside der.mjs,
// which adds the normal way and waits for the hub's change.
//
// The page asks the source for a tentative todo before the reader has typed anything
// (`todo_new`). The entry row is that doc. What the reader types is staged on it, and the add
// (`list.add`) makes it a member under the same key: its row shows at once, tagged `new`, and is
// the same doc when the hub's membership lists it. The page holds a spare, so the next entry row
// is there the moment one is added, and it asks again when its doc is gone, as after a reconnect.
// Both list actions queue: the hub checks the list's version for each, so the request for the next
// spare waits for the add and carries the version it produced.
import { track } from '../../gad/track.mjs';
import { Doc } from '../../gad/doc.mjs';
import { h } from '../lib/h.mjs';

/** The element's own state, a local doc: the keys of its entry doc and its spare. */
export class Entry extends Doc { static kind = 'todo_entry'; }

class El extends HTMLElement {
  connectedCallback() {
    if (this.handle) return this.handle.connect();
    this.slots = this.store.local('todo_entry', this.id || 'list', { entry: null, spare: null });
    this.inputs = new Map(); // entry key → its input, kept across draws so the caret stays
    this.asking = false;
    this.view = h('div', { class: 'view' }, h('p', {}, '…'));
    this.append(h('h2', {}, 'A list with a tentative entry row'), this.view);
    this.handle = track(this, () => {
      const typing = this.view.contains(document.activeElement) && document.activeElement.matches('.entry input');
      this.view.replaceChildren(...this.draw());
      if (typing || this.to_entry) this.view.querySelector('.entry input')?.focus();
      this.to_entry = false;
    }, { name: `${this.id || 'list'}:example-todo-list` });
  }

  disconnectedCallback() { this.handle.disconnect(); }

  get list() { return this.store.doc('todo_list', 'main'); }

  draw() {
    const shown = this.list.combined();
    if (!shown) return [h('p', {}, '…')];
    const { entry, spare } = this.slots.data;
    const entry_doc = entry && this.store.doc('todo', entry);
    // Read, so both stay held: a pushed doc nobody reads is released after the link's grace.
    const usable = entry_doc?.data !== undefined && !entry_doc.gone;
    if (spare) void this.store.doc('todo', spare).data;
    queueMicrotask(() => this.fill());
    return [h('ul', {}, shown.rows.map((r) => this.item(r)), usable && this.entry_row(entry_doc))];
  }

  // A row of the list. A `new` row shows what the reader typed until its data arrives.
  item({ doc, tag }) {
    const name = doc.doc_new?.name ?? doc.data?.name ?? '';
    return h('li', { 'data-key': doc.key, 'data-tag': tag, 'data-state': doc.shown_state },
      h('input', { type: 'checkbox', checked: doc.data?.done === true, disabled: tag === 'new',
        onchange: () => doc.action('set', { done: !doc.data.done }).catch((error) => console.warn(`${doc.id} set:`, error)) }),
      h('span', { class: 'name', done: doc.data?.done }, name));
  }

  // The entry row: the tentative doc, drawn as a row of the list.
  entry_row(doc) {
    let input = this.inputs.get(doc.key);
    if (!input) {
      input = h('input', { class: 'new_item', placeholder: 'New todo', value: doc.doc_new?.name ?? '', oninput: () => doc.stage({ name: input.value }) });
      this.inputs.set(doc.key, input);
    }
    return h('li', { class: 'entry', 'data-key': doc.key, 'data-tentative': doc.tentative },
      h('form', { onsubmit: (e) => { e.preventDefault(); this.add(doc, input.value); } }, input, h('button', {}, 'Add')));
  }

  add(doc, name) {
    if (!name) return;
    doc.stage({ name });
    const staged = doc.doc_new;
    // The staged text shows in the `new` row; once the add has settled the doc's own data holds it.
    this.list.add(doc, 'todo_add', { todo: doc.key, name }, { queue: true }).then(
      () => { if (doc.doc_new === staged) doc.unstage(); },
      (error) => console.warn(`${this.list.id} todo_add:`, error));
    this.inputs.delete(doc.key);
    this.to_entry = true;
    this.set_slots({ entry: this.slots.data.spare, spare: null });
    this.fill();
  }

  // Keeps an entry doc and a spare: moves the spare up when the entry is used or gone, and asks
  // the source for the next spare. An entry that went (its connection was lost) hands its text on.
  fill() {
    let { entry, spare } = this.slots.data;
    const dead = (key) => { const d = this.store.doc('todo', key); return d.gone || d.state === 'missing'; };
    let text;
    if (entry && dead(entry)) { text = this.store.doc('todo', entry).doc_new; this.inputs.delete(entry); entry = null; }
    if (spare && dead(spare)) spare = null;
    if (!entry && spare) {
      entry = spare;
      spare = null;
      if (text) this.store.doc('todo', entry).stage(text);
    }
    this.set_slots({ entry, spare });
    if (spare || this.asking || !this.isConnected) return;
    this.asking = true;
    this.list.action('todo_new', {}, { queue: true }).then(
      (ref) => { this.asking = false; this.set_slots({ ...this.slots.data, spare: ref.key }); this.fill(); },
      (error) => { this.asking = false; console.warn(`${this.list.id} todo_new:`, error); });
  }

  set_slots(next) {
    const now = this.slots.data;
    if (now.entry !== next.entry || now.spare !== next.spare) this.store.apply(this.slots, { data: next });
  }
}
customElements.define('example-todo-list', El);
