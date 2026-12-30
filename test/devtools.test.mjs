// The DevTools formatter for docs (gad/devtools.mjs): what `header` and `body`
// hand Chrome for a doc and for anything else, that all of it is JsonML Chrome
// accepts, and that making it reads without recording, loading or starting
// anything. The browser half is smoke/devtools-page.mjs.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { world, reads_of } from '../gad/engine.mjs';
import { Doc } from '../gad/doc.mjs';
import { Store } from '../gad/store.mjs';
import { Collection } from '../gad/collection.mjs';
import { formatter_doc } from '../gad/devtools.mjs';
import { Sandbox } from '../examples/todo/model/sandbox.mjs';

// @tt-exercises gad/inspect.mjs

class Session extends Doc {
  static kind = 'session';
  static relations = { tree: { kind: 'tree' }, steps: { kind: 'step', many: true } };
  static computed = {
    label() { const d = this.data; return d && d.title; },
    tags() { return this.data?.tags; },
    tree_name() { const t = this.store.doc('tree', 'main'); return t.data?.name; },
    boom() { throw new Error('boom'); },
  };

  static prepared = { status() { return this.data && 'idle'; } };
}
class Tree extends Doc { static kind = 'tree'; }
class Step extends Doc { static kind = 'step'; }
class List extends Collection { static kind = 'list'; }

function make() {
  const subs = [];
  const store = new Store({ source: { sub(d) { subs.push(d.id); }, unsub() {} } }).register(Session, Tree, Step, List);
  return { store, subs };
}
const v = (ver_g) => ({ ver_base: 1, ver_g });

// The elements Chrome's console accepts in a formatter's JsonML.
const TAGS = new Set(['span', 'div', 'ol', 'li', 'table', 'tr', 'td', 'object']);

// Every array in `jsonml` is an element `[tag, attributes, ...children]`; a child is text or an element.
function check_jsonml(node, at = 'root') {
  assert.ok(Array.isArray(node), `${at} is an element`);
  const [tag, attributes, ...children] = node;
  assert.ok(TAGS.has(tag), `${at}: ${JSON.stringify(tag)} is not an element Chrome allows`);
  assert.ok(attributes !== null && typeof attributes === 'object' && !Array.isArray(attributes), `${at}: attributes`);
  if (tag === 'object') {
    assert.ok('object' in attributes, `${at}: an object reference names its object`);
    assert.equal(children.length, 0);
    return;
  }
  children.forEach((child, i) => {
    if (typeof child !== 'string') check_jsonml(child, `${at}>${tag}[${i}]`);
  });
}

// The body's rows as `{name: cell}`.
function rows_of(body) {
  const [, , ...rows] = body;
  return Object.fromEntries(rows.map(([, , [, , name], [, , cell]]) => [name, cell]));
}

describe('the header names a doc and owns nothing else', () => {
  it('names a doc by kind#key and its state', () => {
    const { store } = make();
    const doc = store.doc('session', 's1');
    assert.deepEqual(formatter_doc.header(doc), ['span', {}, ['span', { style: 'color:#994700;font-weight:bold' }, 'session#s1'], ' ', 'initiating']);
    store.net.link = 'up';
    store.set_facts(doc, { subscribed: true, live: true });
    store.apply(doc, { data: { title: 'One' }, version: v(1) });
    assert.equal(formatter_doc.header(doc)[4], 'normal');
    check_jsonml(formatter_doc.header(doc));
  });

  it('includes a collection\'s state, which Gad\'s own base class does not hide', () => {
    const { store } = make();
    const list = store.doc('list', 'l');
    store.apply(list, { data: {}, members: [], version: v(1) });
    assert.deepEqual(formatter_doc.header(list).slice(3), [' ', list.state]);
  });

  it('leaves a derived doc\'s state to the body, so the header runs no computed data', () => {
    let runs = 0;
    class Sum extends Doc {
      static kind = 'sum';
      static computed = { data() { runs++; return 1; } };
    }
    const store = new Store({ source: { sub() {}, unsub() {} } }).register(Sum);
    const doc = store.doc('sum', 's');
    assert.deepEqual(formatter_doc.header(doc), ['span', {}, ['span', { style: 'color:#994700;font-weight:bold' }, 'sum#s']]);
    assert.equal(runs, 0);
    assert.equal(rows_of(formatter_doc.body(doc)).state, doc.state);
  });

  it('leaves a kind lock to the body, so the header runs no lock computation', () => {
    let runs = 0;
    class Lockable extends Doc {
      static computed = { lock_label() { runs++; return 'locked by the kind'; } };
      get kind_lock() { return this.lock_label; }
    }
    class Card extends Lockable { static kind = 'card'; }
    const store = new Store({ source: { sub() {}, unsub() {} } }).register(Card);
    const doc = store.doc('card', 'c');
    store.apply(doc, { data: {}, version: v(1) });
    assert.deepEqual(formatter_doc.header(doc), ['span', {}, ['span', { style: 'color:#994700;font-weight:bold' }, 'card#c']]);
    assert.equal(runs, 0);
    assert.equal(rows_of(formatter_doc.body(doc)).state, 'locked');
  });

  it('returns null for anything that is not a Gad doc', () => {
    for (const other of [{}, null, undefined, 42, 'session#s1', [], world.observable({ id: 'x#y', state: 'normal' }), () => {}]) {
      assert.equal(formatter_doc.header(other), null);
    }
  });

  it('returns null for a value that instanceof throws on', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    assert.equal(formatter_doc.header(proxy), null);
  });

  it('has a body',() => assert.equal(formatter_doc.hasBody(), true));
});

describe('the body is a table of what the doc holds', () => {
  it('shows a value not there yet as ...', () => {
    const { store } = make();
    const rows = rows_of(formatter_doc.body(store.doc('session', 's1')));
    assert.equal(rows.doc_db, '...');
    assert.equal(rows.label, '...');
    assert.equal(rows.status, '...');
    assert.equal(rows.tree, '...');
    assert.ok(!('doc_old' in rows) && !('doc_new' in rows) && !('members' in rows));
  });

  it('lists the versions when set, the facts and the kind\'s values', () => {
    const { store } = make();
    const doc = store.doc('session', 's1');
    store.apply(doc, { data: { title: 'One', tags: ['a', 'b'] }, version: v(1) });
    store.apply(doc, { data: { title: 'Two', tags: ['a'] }, version: v(2) });
    doc.stage({ title: 'Three' });
    const body = formatter_doc.body(doc);
    check_jsonml(body);
    assert.equal(body[0], 'table');
    const rows = rows_of(body);
    assert.deepEqual(Object.keys(rows), ['doc_db', 'doc_old', 'doc_new', 'error', 'lock', 'jobs', 'flux', 'live', 'cached',
      'label', 'tags', 'tree_name', 'boom', 'status', 'tree', 'steps']);
    assert.deepEqual(rows.doc_db, ['object', { object: doc.doc_db }]);
    assert.deepEqual(rows.doc_old, ['object', { object: doc.doc_old }]);
    assert.deepEqual(rows.doc_new, ['object', { object: doc.doc_new }]);
    assert.equal(rows.error, 'null');
    assert.equal(rows.live, 'false');
    assert.deepEqual(rows.jobs, ['object', { object: doc.jobs }]);
    assert.equal(rows.label, 'Two');
    assert.equal(rows.tree, 'null');
  });

  it('wraps an array value in an element', () => {
    const { store } = make();
    const doc = store.doc('session', 's1');
    store.apply(doc, { data: { tags: ['a', 'b'] }, version: v(1) });
    assert.deepEqual(rows_of(formatter_doc.body(doc)).tags, ['object', { object: doc.data.tags }]);
  });

  it('shows a failed value with its provenance path', () => {
    const { store } = make();
    assert.equal(rows_of(formatter_doc.body(store.doc('session', 's1'))).boom, 'error: boom (session#s1.boom)');
  });

  it('names what threw when its message is empty', () => {
    class Quiet extends Doc {
      static kind = 'quiet';
      static computed = { mute() { throw new TypeError(); } };
    }
    const store = new Store({ source: { sub() {}, unsub() {} } }).register(Quiet);
    assert.equal(rows_of(formatter_doc.body(store.doc('quiet', 'q'))).mute, 'error: TypeError (quiet#q.mute)');
  });

  it('shows a started prepared value and a referent that has data', () => {
    const { store } = make();
    const doc = store.doc('session', 's1');
    const tree = store.doc('tree', 't');
    store.apply(tree, { data: { name: 'main' }, version: v(1) });
    store.apply(doc, { data: { tree: 't' }, version: v(2) });
    assert.equal(doc.status, 'idle');
    const rows = rows_of(formatter_doc.body(doc));
    assert.equal(rows.status, 'idle');
    assert.deepEqual(rows.tree, ['object', { object: tree }]);
  });

  it('lists an inherited kind\'s values, the base kind\'s first and an overridden one once', () => {
    class Base extends Doc {
      static kind = 'base';
      static computed = { first() { return 'base'; }, second() { return 'base'; } };
    }
    class Sub extends Base {
      static kind = 'sub';
      static computed = { first() { return 'sub'; }, third() { return 'sub'; } };
    }
    const store = new Store({ source: { sub() {}, unsub() {} } }).register(Sub);
    const [, , ...rows] = formatter_doc.body(store.doc('sub', 's'));
    const names = rows.map(([, , [, , name]]) => name);
    assert.deepEqual(names.slice(names.indexOf('cached') + 1), ['first', 'second', 'third']);
  });

  it('lists a collection\'s members',() => {
    const { store } = make();
    const list = store.doc('list', 'l');
    store.apply(list, { data: {}, members: [{ kind: 'step', key: 'a' }], version: v(1) });
    const body = formatter_doc.body(list);
    check_jsonml(body);
    assert.deepEqual(rows_of(body).members, ['object', { object: list.members }]);
  });
});

describe('a formatter only reads', () => {
  it('records nothing, subscribes no doc, counts no hit or computed read and starts no prepared value', () => {
    const { store, subs } = make();
    const doc = store.doc('session', 's1');
    store.apply(doc, { data: { title: 'One', tree: 't', steps: ['a', 'b'] }, version: v(1) });
    const before = { subs: [...subs], hits: { ...store.stats().hits }, computed: store.stats().computed, prepared: store.stats().prepared };
    const { reads, error } = reads_of(() => { formatter_doc.header(doc); formatter_doc.body(doc); });
    assert.equal(error, undefined);
    assert.deepEqual(reads, []);
    assert.deepEqual(subs, before.subs);
    assert.deepEqual(store.stats().hits, before.hits);
    assert.deepEqual(store.stats().computed, before.computed);
    assert.deepEqual(store.stats().prepared, before.prepared);
  });

  it('adds no doc to the store for a value that reads an absent one', () => {
    const { store } = make();
    const doc = store.doc('session', 's1');
    store.apply(doc, { data: { tree: 't', steps: ['a'] }, version: v(1) });
    const before = [...store.docs.keys()];
    formatter_doc.body(doc);
    assert.deepEqual([...store.docs.keys()], before);
  });

  it('shows a computed array of docs only when the store holds every doc', () => {
    let made = 0;
    class TodoGroup extends Doc {
      static kind = 'todo_group';
      constructor(key) { super(key); made++; }
    }
    const store = new Store({ source: { sub() {}, unsub() {} } }).register(Sandbox, TodoGroup);
    const sandbox = store.doc('sandbox', 's');
    const long = store.peek('todo_group', 's/long');
    assert.equal(rows_of(formatter_doc.body(sandbox)).todo_groups, '...');
    assert.equal(made, 1);
    assert.deepEqual([...store.docs.keys()], ['sandbox#s', 'todo_group#s/long']);
    const short = store.peek('todo_group', 's/short');
    assert.deepEqual(rows_of(formatter_doc.body(sandbox)).todo_groups, ['object', { object: [long, short] }]);
    assert.equal(made, 2);
  });

  it('shows a value as ... when the kind catches the lookup of an absent doc', () => {
    class Guarded extends Doc {
      static kind = 'guarded';
      static computed = {
        tree_name() {
          try { return this.store.doc('tree', 'absent').data?.name; } catch { return 'fallback'; }
        },
      };
    }
    const store = new Store({ source: { sub() {}, unsub() {} } }).register(Guarded, Tree);
    const doc = store.doc('guarded', 'g');
    assert.equal(rows_of(formatter_doc.body(doc)).tree_name, '...');
    assert.deepEqual([...store.docs.keys()], ['guarded#g']);
  });

  it('leaves the doc as it was', () => {
    const { store } = make();
    const doc = store.doc('session', 's1');
    store.apply(doc, { data: { title: 'One' }, version: v(1) });
    const before = JSON.stringify(doc);
    formatter_doc.body(doc);
    assert.equal(JSON.stringify(doc), before);
  });

  it('registers nothing where there is no window', () => {
    assert.equal(typeof window, 'undefined');
    assert.equal(globalThis.devtoolsFormatters, undefined);
  });
});
