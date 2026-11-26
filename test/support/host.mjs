/**
 * A host as `track` sees an element, for tests that draw without a DOM: a
 * `localName`, attributes, and `out` for what a draw shows.
 */
export function stand_in(name = 'h') {
  const attributes = new Map();
  return {
    localName: name,
    out: undefined,
    setAttribute(k, v) { attributes.set(k, String(v)); },
    removeAttribute(k) { attributes.delete(k); },
    getAttribute(k) { return attributes.get(k) ?? null; },
  };
}
