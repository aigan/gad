// components/example/todo/der.mjs in the new design, on the built Gad.
// Copied from the lab's todo-der/der.mjs and changed only where the library is
// not the lab's: the store is the element's `store` property (one per tab, no
// global), plain DOM through h() replaces lit-html, and need() and row() are
// track's. Added for the demos: a local filter doc, each row's state, the
// acknowledgement of another agent's change, flux, and a failing value drawn
// in its row's place.
import { track, need, row } from '../../gad/track.mjs';
import { Doc, can_act } from '../../gad/doc.mjs';
import { h } from '../lib/h.mjs';

/** The element's own per-origin state: a local doc, never subscribed. */
export class Filter extends Doc { static kind = 'filter'; }

// What the row shows of a change another agent made: doc_old beside doc_db.
function was(todo) {
  const old = todo.doc_old;
  if (todo.acknowledged || !old || !todo.data) return;
  const what = old.name !== todo.data.name ? `was "${old.name}"` : old.done !== todo.data.done ? `was ${old.done ? 'done' : 'open'}` : 'changed';
  return h('span', { class: 'was' }, what, ' ', h('button', { class: 'ack', onclick: () => todo.acknowledge() }, 'Acknowledge'));
}

function editing(todo) {
  const flux = Object.entries(todo.flux ?? {});
  if (flux.length) return h('span', { class: 'flux' }, flux.map(([field, f]) => `✎ ${field} by ${f.by}`).join(', '));
}

class El extends HTMLElement {
  connectedCallback() {
    if (this.handle) return this.handle.connect();
    this.filter = this.store.local('filter', this.id || 'todo', { show: 'all' });
    this.input = h('input', { id: 'new_item', placeholder: 'New todo' });
    this.view = h('div', { class: 'view' }, h('p', {}, '…'));
    this.append(
      h('form', { onsubmit: (e) => { e.preventDefault(); this.add(); } }, this.input, h('button', {}, 'Add'),
        h('label', {}, h('input', { type: 'checkbox', class: 'open-only', onchange: (e) => this.store.apply(this.filter, { data: { show: e.target.checked ? 'open' : 'all' } }) }), ' open only')),
      this.view);
    this.handle = track(this, () => this.view.replaceChildren(...this.draw()), { name: `${this.id || 'todo'}:example-todo-der` });
  }

  disconnectedCallback() { this.handle.disconnect(); }

  draw() {
    const server = this.store.doc('server', 'main');
    const [sandbox] = need(server.sandbox);
    return sandbox.todo_groups.map((group) => this.group(group));
  }

  group(group) {
    if (!group.data) return;
    const show = this.filter.data.show;
    const todos = group.data.todos.filter((todo) => show === 'all' || !todo.data.done);
    return h('section', { 'data-group': group.key },
      h('h2', {}, group.data.name),
      h('p', { class: 'percent' }, `${group.percent_done}% done`),
      h('ul', {}, todos.map((todo) => this.item(todo))));
  }

  item(todo) {
    return row(() => h('li', { 'data-key': todo.key, 'data-state': todo.shown_state },
      h('input', { type: 'checkbox', checked: todo.data.done, onchange: () => this.act(todo, 'set', { done: !todo.data.done }) }),
      h('span', { class: 'name', done: todo.data.done }, todo.label),
      was(todo), editing(todo),
      h('button', { class: 'remove', disabled: can_act(this.store.doc('server', 'main').sandbox) !== '',
        onclick: () => this.act(this.store.doc('server', 'main').sandbox, 'todo_remove', { todo: todo.key }) }, 'Remove')),
    (error) => h('li', { 'data-key': todo.key, class: 'failed' }, `${todo.id}: ${error.message}`));
  }

  add() {
    const sandbox = this.store.doc('server', 'main').sandbox;
    if (sandbox && this.input.value) this.act(sandbox, 'todo_add', { name: this.input.value });
    this.input.value = '';
  }

  // An action's failure is on the doc as its action error; the promise is only waited on here.
  act(doc, name, params) { return doc.action(name, params).catch((error) => console.warn(`${doc.id} ${name}:`, error)); }
}
customElements.define('example-todo-der', El);
