// <gad-demo src="…/name.mjs">: a live demo beside the source that runs it.
//
// The element's own children are the "Try it" text. It imports the module `src` names, calls
// its default export with a stage to draw in, and shows the module's text next to it, so what
// the reader reads is what runs. A demo module looks like this:
//
//   export default function demo(stage, { log }) { …draw into stage…; return () => stop(); }
//   export async function check(stage, { until, click, type, text, sleep }) { …; return { ok, …saw }; }
//
// `demo` returns what undoes it (links stopped, track handles disconnected); Reset calls that
// and runs the demo again. `check` is optional: it drives a fresh run of the demo the way a
// reader would and says what it saw. A page opened with `?check` runs every demo's check and
// posts the outcome (guide/lib/page.mjs), which is how `npm run smoke:guide` knows the demos work.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `pred()` is truthy and returns that value; throws naming `what` after `ms`. */
async function until(pred, what = 'the expected state', ms = 4000) {
  const t0 = performance.now();
  for (;;) {
    const got = pred();
    if (got) return got;
    if (performance.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

/** What a demo and its check are handed, bound to one stage. */
function tools(stage, logged) {
  const find = (target) => {
    if (typeof target !== 'string') return target;
    try { return stage.querySelector(target); } catch { return null; } // a button's label is no selector
  };
  const must = (target) => {
    const node = find(target);
    if (!node) throw new Error(`nothing in the demo matches ${target}`);
    return node;
  };
  return {
    sleep, until,
    /** Adds a line under the demo. */
    log(...parts) {
      logged.textContent += `${parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}\n`;
      logged.scrollTop = logged.scrollHeight;
    },
    /** The log's lines so far. */
    lines: () => logged.textContent.split('\n').filter(Boolean),
    /** Clicks the element a selector names, or the first button with exactly this label. */
    click(target) {
      const node = find(target) ?? [...stage.querySelectorAll('button')].find((b) => b.textContent.trim() === target);
      if (!node) throw new Error(`nothing in the demo to click for ${target}`);
      node.click();
      return node;
    },
    /** Types `value` into an input the way a reader does: the value, then `input` and `change`. */
    type(target, value) {
      const node = must(target);
      node.value = value;
      node.dispatchEvent(new Event('input', { bubbles: true }));
      node.dispatchEvent(new Event('change', { bubbles: true }));
      return node;
    },
    /** The trimmed text of the first match, or `null`. */
    text: (target) => find(target)?.textContent.trim() ?? null,
    /** The trimmed text of every match. */
    texts: (selector) => [...stage.querySelectorAll(selector)].map((n) => n.textContent.trim()),
  };
}

class GadDemo extends HTMLElement {
  connectedCallback() {
    if (this.frame) return;
    const src = new URL(this.getAttribute('src'), document.baseURI);
    this.src = src;
    const tryit = el('div', { className: 'try' }, ...this.childNodes);
    this.stage = el('div', { className: 'live' });
    this.logged = el('pre', { className: 'log' });
    this.logged.setAttribute('aria-live', 'polite');
    const code = el('code');
    const reset = el('button', { type: 'button', textContent: 'Reset' });
    reset.addEventListener('click', () => this.run());
    const copy = el('button', { type: 'button', textContent: 'Copy source' });
    copy.addEventListener('click', async () => {
      await navigator.clipboard?.writeText(code.textContent).then(() => { copy.textContent = 'Copied'; }, () => { copy.textContent = 'Copy failed'; });
      setTimeout(() => { copy.textContent = 'Copy source'; }, 1500);
    });
    const file = src.pathname.split('/').slice(-3).join('/');
    this.frame = el('div', { className: 'frame split' },
      el('div', {}, this.stage, this.logged),
      el('div', { className: 'source' }, el('pre', { tabIndex: 0 }, code)));
    this.frame.lastChild.firstChild.setAttribute('aria-label', `Source of ${file}`);
    this.append(...(tryit.childNodes.length ? [tryit] : []), this.frame,
      el('div', { className: 'bar' }, el('a', { className: 'file', href: src.href, textContent: file }), copy, reset));
    fetch(src).then((res) => res.text()).then((text) => { code.textContent = text; }, () => { code.textContent = '(the source could not be read)'; });
    this.ready = this.run();
  }

  disconnectedCallback() { this.stop(); }

  stop() {
    try { this.undo?.(); } catch (error) { console.warn(`${this.src.pathname}: its undo threw`, error); }
    this.undo = null;
  }

  /** Runs the demo from the start in an empty stage. Resolves once it has drawn its first frame. */
  run() {
    // One run at a time: a Reset pressed while a demo is still starting waits for it, so its undo is not lost.
    this.running = (this.running ?? Promise.resolve()).then(() => this.#run());
    return this.running;
  }

  async #run() {
    this.stop();
    this.broken = null;
    this.stage.replaceChildren();
    this.logged.textContent = '';
    try {
      this.module = await import(this.src.href);
      this.undo = await this.module.default(this.stage, tools(this.stage, this.logged));
    } catch (error) {
      console.error(error);
      this.stage.replaceChildren(el('p', { className: 'failed', textContent: `This demo did not start: ${error.message}` }));
      this.broken = error;
    }
  }

  /** Runs the module's check on a fresh run of the demo. Resolves `{ok, …}`; `{ok: true, unchecked: true}` when it has none. */
  async check() {
    await this.ready;
    if (this.broken) return { ok: false, error: `did not start: ${this.broken.message}` };
    if (!this.module.check) return { ok: true, unchecked: true };
    try {
      await this.run();
      const saw = await this.module.check(this.stage, tools(this.stage, this.logged));
      this.dataset.check = saw?.ok ? 'pass' : 'fail';
      return saw ?? { ok: false, error: 'check returned nothing' };
    } catch (error) {
      this.dataset.check = 'fail';
      return { ok: false, error: `${error.message}\n${error.stack}` };
    }
  }
}
customElements.define('gad-demo', GadDemo);
