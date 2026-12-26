// The browser half of the formatter's tests (test/devtools.test.mjs is the
// node half): the module pushes onto window.devtoolsFormatters beside what is
// there, and a logged doc reaches Chrome's console. The smoke script reads the
// two console lines: the doc, which Chrome formats, and the page's own outcome.
import { Doc } from '../gad/doc.mjs';
import { Store } from '../gad/store.mjs';

const other = { header: () => null, hasBody: () => false };
window.devtoolsFormatters = [other];
const { formatter_doc } = await import('../gad/devtools.mjs');

class Todo extends Doc {
  static kind = 'todo';
  static computed = { label() { return this.data?.name; }, tags() { return this.data?.tags; } };
}
const store = new Store().register(Todo);
const doc = store.doc('todo', 't1');
store.apply(doc, { data: { name: 'Write the formatter', tags: ['a', 'b'] }, version: { ver_base: 1, ver_g: 1 } });

const formatters = window.devtoolsFormatters;
const owner = formatters.find((f) => f.header(doc) !== null);
const result = {
  kept_other: formatters[0] === other,
  pushed: formatters.length === 2 && formatters[1] === formatter_doc,
  owns_doc: owner === formatter_doc,
  owns_nothing_else: formatter_doc.header({}) === null && formatter_doc.header(store) === null,
};
result.ok = Object.values(result).every(Boolean);
console.log(doc);
document.getElementById('result').textContent = JSON.stringify(result, null, 1);
document.body.dataset.smoke = result.ok ? 'pass' : 'fail';
console.log('smoke-result', JSON.stringify(result));
