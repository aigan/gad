// A path is a chain of property reads. shop.featured is a product doc, .maker a maker doc,
// .label a value the maker's kind computes. When a step throws, the error lists every computed
// value and relation it passed through on the way out.
import { Doc } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Maker extends Doc {
  static kind = 'maker';
  static computed = { label() {
    if (!this.data.country) throw new Error('a maker needs a country');
    return `${this.data.name} (${this.data.country})`;
  } };
}
class Product extends Doc { static kind = 'product'; static relations = { maker: { kind: 'maker' } }; }
class Shop extends Doc {
  static kind = 'shop';
  static relations = { featured: { kind: 'product' } };
  // A computed value that walks the same chain: its name is added to a failure's path.
  static computed = { headline() {
    const product = this.featured;
    return product?.maker && `Today: ${product.data.name} by ${product.maker.label}`;
  } };
}

export default function demo(stage) {
  stage.innerHTML = `
    <p class="row"><label>shop. <input id="path" value="featured.maker.label" size="24"></label></p>
    <p class="value" id="value"></p>
    <p class="row"><button id="p2">Feature the stool</button><button id="p1">Feature the lamp</button></p>`;
  const world = make_world({ kinds: [Maker, Product, Shop], docs: [
    { kind: 'shop', key: 's1', data: { featured: 'p1' } },
    { kind: 'product', key: 'p1', data: { name: 'Lamp', maker: 'm1' } },
    { kind: 'product', key: 'p2', data: { name: 'Stool', maker: 'm2' } },
    { kind: 'maker', key: 'm1', data: { name: 'Lund Glas', country: 'SE' } },
    { kind: 'maker', key: 'm2', data: { name: 'Nord Trä' } },             // no country: its label throws
  ] });
  const { store } = world.tab('ann');
  const path = stage.querySelector('#path');
  const out = stage.querySelector('#value');

  const view = track(out, () => {
    const shop = store.doc('shop', 's1');
    try {
      // This page's own walker: one property read per step. Gad has no path strings.
      const value = path.value.split('.').filter(Boolean).reduce((at, step) => (at === undefined || at === null ? at : at[step]), shop);
      out.className = 'value';
      out.textContent = value instanceof Doc ? value.id : value === undefined ? 'undefined' : JSON.stringify(value);
    } catch (error) {
      out.className = 'value error';
      out.textContent = `${error.message}, through ${error.provenance.join(' → ')}`;
    }
  });
  path.oninput = () => view.request_update('path');
  for (const key of ['p1', 'p2']) stage.querySelector(`#${key}`).onclick = () => store.doc('shop', 's1').action('set', { featured: key }, { queue: true });
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, until }) {
  const saw = {};
  const read = async (path, want) => {
    type('#path', path);
    saw[path || 'label'] = await until(() => text('#value') === want && want, `shop.${path} to read ${want} (it reads ${text('#value')})`);
  };
  await until(() => text('#value') === '"Lund Glas (SE)"', 'the first read');
  await read('featured.maker', 'maker#m1');
  await read('featured', 'product#p1');
  await read('headline', '"Today: Lamp by Lund Glas (SE)"');
  click('#p2');
  saw.broken = await until(() => text('#value').startsWith('a maker needs') && text('#value'), 'the failure');
  type('#path', 'featured.maker.label');
  saw.direct = await until(() => text('#value') !== saw.broken && text('#value'), 'the direct read failing');
  click('#p1');
  await until(() => text('#value') === '"Lund Glas (SE)"', 'the chain mended');
  const ok = saw.broken === 'a maker needs a country, through maker#m2.label → shop#s1.headline'
    && saw.direct === 'a maker needs a country, through maker#m2.label';
  return { ok, ...saw };
}
