// A kind's class declares its shape in code: what it computes, what it keeps prepared, which
// docs it refers to. Store.register checks the names before it installs anything.
import { Doc, relations_of } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { shape_of } from '../../../gad/cache.mjs';

class Person extends Doc { static kind = 'person'; }

// A clean kind: three declarations, three different names.
class Card extends Doc {
  static kind = 'card';
  static shape = 2; // the version of its cached form (gad/cache.mjs); 1 when a kind names none
  static computed = { shout() { return this.data?.title.toUpperCase(); } };
  static prepared = { words() { return this.data?.title.split(' '); } };
  static relations = { owner: { kind: 'person' } };
}
// One name declared as two things.
class Twice extends Doc {
  static kind = 'twice';
  static computed = { n() { return 1; } };
  static prepared = { n() { return 2; } };
}
// A name Doc itself defines.
class Shadow extends Doc {
  static kind = 'shadow';
  static computed = { state() { return 'mine'; } };
}
const KINDS = { card: Card, twice: Twice, shadow: Shadow };

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="card">Register Card</button><button id="twice">Register Twice</button><button id="shadow">Register Shadow</button></div>
    <p id="result" class="muted">Nothing registered yet.</p>
    <p class="muted">kinds in the store: <output id="kinds">none</output></p>`;
  const result = stage.querySelector('#result');

  for (const [id, Kind] of Object.entries(KINDS)) {
    stage.querySelector(`#${id}`).onclick = () => {
      const store = new Store().register(Person); // a fresh store each time
      try {
        store.register(Kind);
        const refs = Object.entries(relations_of(Kind)).map(([field, to]) => `${field} → ${to.kind}`);
        // The declarations are getters on every doc of the kind now.
        const doc = store.local(Kind.kind, 'c1', { title: 'Buy milk' });
        result.className = '';
        result.textContent = `computed: ${Object.keys(Kind.computed)} · prepared: ${Object.keys(Kind.prepared)} · relations: ${refs}`
          + ` · cache shape: ${shape_of(Kind)} · doc.shout = ${doc.shout}`;
      } catch (error) {
        result.className = 'error';
        result.textContent = `${error.name}: ${error.message}`;
      }
      stage.querySelector('#kinds').textContent = [...store.kinds.keys()].join(', ');
    };
  }
  return () => {};
}

export async function check(stage, { click, text }) {
  click('#card');
  const card = [text('#result'), text('#kinds')];
  click('#twice');
  const twice = [text('#result'), text('#kinds')];
  click('#shadow');
  const shadow = [text('#result'), text('#kinds')];
  return {
    ok: card[0] === 'computed: shout · prepared: words · relations: owner → person · cache shape: 2 · doc.shout = BUY MILK'
      && card[1] === 'person, card'
      && twice[0] === 'TypeError: twice.n is both computed and prepared' && twice[1] === 'person'
      && shadow[0] === "TypeError: shadow.state shadows Doc's own state" && shadow[1] === 'person',
    card, twice, shadow,
  };
}
