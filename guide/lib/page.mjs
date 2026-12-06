// Every page of the guide loads this one module. It defines <gad-demo>, turns on Gad's
// development checks, marks the current page in the top band, adds previous and next to every page
// in the reading order, and, when the page is opened with `?check`, runs each demo's check and reports them.
import { configure } from '../../gad/track.mjs';
import './demo.mjs';
import { PAGES } from './toc.mjs';

// What a draw, a row() or a prepared value threw. Any of it fails the page's check. A demo that
// shows a failure on purpose calls configure({report}) itself; track has one reporter, so from
// then on this list sees nothing on that page and the demo's own check asserts what was reported.
const reported = [];
configure({ development: true, report: (error, handle) => { reported.push(`${handle?.name ?? 'a draw'}: ${error.message}`); console.warn(error); } });

const here = new URL(location.href);
const same = (href) => new URL(href, here).pathname.replace(/index\.html$/, '') === here.pathname.replace(/index\.html$/, '');
for (const a of document.querySelectorAll('.site a')) if (same(a.href)) a.setAttribute('aria-current', 'page');

// Previous and next at the foot of the page, from the one reading order in toc.mjs.
const guide = new URL('../', import.meta.url);
const at = PAGES.findIndex((page) => same(new URL(page.file, guide)));
const main = document.querySelector('main');
if (at >= 0 && main) {
  main.querySelector('nav.pager')?.remove();
  const pager = document.createElement('nav');
  pager.className = 'pager';
  pager.setAttribute('aria-label', 'Previous and next page');
  for (const [page, rel, label] of [[PAGES[at - 1], 'prev', '« Previous'], [PAGES[at + 1], 'next', 'Next »']]) {
    if (!page) continue;
    const a = document.createElement('a');
    Object.assign(a, { className: rel, rel, href: new URL(page.file, guide).href });
    a.append(Object.assign(document.createElement('small'), { textContent: label }), document.createElement('br'), page.title);
    pager.append(a);
  }
  main.append(pager);
}

if (here.searchParams.has('check')) {
  await customElements.whenDefined('gad-demo');
  const results = {};
  for (const demo of document.querySelectorAll('gad-demo')) {
    const src = demo.getAttribute('src');
    let name = src;
    for (let n = 2; name in results; n += 1) name = `${src} (${n})`; // a module shown twice on a page
    results[name] = await demo.check();
  }
  const pass = Object.values(results).every((r) => r.ok) && reported.length === 0;
  const text = JSON.stringify({ page: here.pathname, pass, reported, results }, null, 1);
  document.body.dataset.smoke = pass ? 'pass' : 'fail';
  const pre = Object.assign(document.createElement('pre'), { id: 'result', textContent: text });
  document.body.append(pre);
  // tools/smoke-guide.mjs waits for this; opened by hand, no server takes it and the page shows the result.
  await fetch(`/smoke-ctl/result?page=${encodeURIComponent(here.pathname)}`, { method: 'POST', body: text }).catch(() => {});
}
