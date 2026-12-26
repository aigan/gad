// The TODO demo's world in one page: one source holding a sandbox and a todo list,
// served by gad/hub.mjs's in-memory hub, and tabs that each have their own
// store and link to it. upgrade() replaces the hub the way a server upgrade
// does: a new hub on the same source takes new connections while the old one
// drains its open requests.
import { relations_of } from '../../gad/doc.mjs';
import { Store } from '../../gad/store.mjs';
import { Hub, Source } from '../../gad/hub.mjs';
import { Link } from '../../gad/link.mjs';
import { in_memory } from '../lib/in-memory.mjs';
import { Server } from './model/server.mjs';
import { Sandbox } from './model/sandbox.mjs';
import { Todo } from './model/todo.mjs';
import { TodoGroup } from './model/todo_group.mjs';
import { TodoList } from './model/todo_list.mjs';
import { Filter } from './der.mjs';
import { Entry } from './list.mjs';
import { actions as sandbox_actions, authorize as sandbox_open } from './hub/sandbox.mjs';
import { actions as list_actions, authorize as list_open } from './hub/todo_list.mjs';

export const KINDS = [Server, Sandbox, Todo, TodoGroup, Filter, TodoList, Entry];

export function make_world() {
  const runs = {}; // `${name} ${req}` → how often the source ran it
  let release = Promise.withResolvers();
  const held = new Set(); // todo keys whose `hold` waits
  // `hold` is the demos' slow action: it runs until release(), then marks the todo done.
  const todo_actions = {
    // The built-in set, named here only so its runs are counted.
    set(params, tx) { tx.set(this, params); },
    async hold(params, tx) {
      held.add(this.key);
      await release.promise;
      held.delete(this.key);
      tx.set(this, { done: true });
      return 'held and done';
    },
  };
  const count = (kind_actions) => Object.fromEntries(Object.entries(kind_actions).map(([name, fn]) => [name, function (params, tx) {
    runs[name] = (runs[name] ?? 0) + 1;
    return fn.call(this, params, tx);
  }]));
  const source = new Source({ owner: 'sandbox', ver_base: 'A', ver_g: 1, kinds: ['server', 'sandbox', 'todo', 'todo_list'],
    actions: { sandbox: count(sandbox_actions), todo: count(todo_actions), todo_list: count(list_actions) },
    // Handlers by kind: a kind with none refuses every action, so `server` takes none.
    authorize: { sandbox: sandbox_open, todo: () => true, todo_list: list_open },
    docs: [
      { kind: 'server', key: 'main', data: { sandbox: 'main' } },
      { kind: 'sandbox', key: 'main', data: { todos: ['t1', 't2', 't3', 't4'] } },
      // The list of list.mjs, empty at the start: its todos are added the tentative way.
      { kind: 'todo_list', key: 'main', data: { name: 'Shopping' }, members: [] },
      { kind: 'todo', key: 't1', data: { name: 'Buy milk', done: false } },
      { kind: 'todo', key: 't2', data: { name: 'Write the quarterly report', done: true } },
      { kind: 'todo', key: 't3', data: { name: 'Call mom', done: false } },
      { kind: 'todo', key: 't4', data: { name: 'Fix the bug!', done: false } },
    ] });
  const relations = Object.fromEntries(KINDS.map((K) => [K.kind, relations_of(K)]));
  let generation = 1;
  let hub = new Hub({ ver_base: 'H1', sources: [source], relations, auto: true });
  let delay_ms = 0;
  const tabs = [];

  return {
    source, runs, held, tabs,
    hub: () => hub,
    /** Every message on every connection takes `ms` from now on: a slow hub. */
    slow(ms) { delay_ms = ms; },
    /** Lets every held action finish. */
    release() { release.resolve(); release = Promise.withResolvers(); },
    /** A tab: its own store and link, connected as `actor`. */
    tab(name, actor = `user:${name}`) {
      const store = new Store().register(...KINDS);
      const { transport, conns } = in_memory(() => hub, { actor, delay: () => delay_ms });
      const link = new Link({ store, transport, tab: name, retry_ms: 50 });
      link.start();
      const tab = { name, actor, store, link, conns };
      tabs.push(tab);
      return tab;
    },
    /** A new hub takes new connections; the old one says offline and drains. Resolves to its stop report. */
    upgrade({ timeout = 5000 } = {}) {
      const old = hub;
      hub = new Hub({ ver_base: `H${++generation}`, sources: [source], relations, auto: true });
      return old.stop({ timeout });
    },
  };
}
