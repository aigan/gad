// The demos' renderer: builds an element from a tag, props and children, in
// place of the lit-html the lab's example used (gad and the examples load no lit, and track
// takes whatever renderer a draw calls). A prop `on<event>` adds a listener; a
// prop the element has as a property (checked, disabled, type, value) is set as
// one; anything else is an attribute. null, undefined and false are left out.

export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && !k.startsWith('data-')) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat(Infinity).filter((c) => c !== undefined && c !== null && c !== false));
  return el;
}
