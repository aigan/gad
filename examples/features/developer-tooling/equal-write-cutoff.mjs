// Writing an equal value changes nothing. A doc's data is frozen all the way down, and a
// write is compared by content: the same size in a new object is not a change, so the host
// that drew it is not drawn again.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { track } from '../../../gad/track.mjs';

class Box extends Doc { static kind = 'box'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="box"></p>
    <p class="muted">draws: <output id="draws">0</output>, writes: <output id="writes">0</output>, data frozen: <output id="frozen"></output></p>
    <div class="row"><button id="same">Write an equal value</button><button id="other">Write a different value</button></div>`;
  const store = new Store().register(Box);
  const box = store.local('box', 'b', { size: { w: 2, h: 3 }, tags: ['a'] });

  const host = stage.querySelector('#box');
  let draws = 0;
  const view = track(host, () => {
    host.textContent = `${box.data.size.w} × ${box.data.size.h}`;
    stage.querySelector('#draws').textContent = ++draws;
    stage.querySelector('#frozen').textContent = Object.isFrozen(box.data.size) && Object.isFrozen(box.data.tags);
  });

  let writes = 0;
  const write = (w) => { store.apply(box, { data: { size: { w, h: 3 }, tags: ['a'] } }); stage.querySelector('#writes').textContent = ++writes; };
  stage.querySelector('#same').onclick = () => write(box.data.size.w);        // a new object, the same content
  stage.querySelector('#other').onclick = () => write(box.data.size.w + 1);
  return () => view.disconnect();
}

export async function check(stage, { click, text, until, sleep }) {
  click('#same'); click('#same'); click('#same');
  await sleep(50);
  const same = { draws: text('#draws'), writes: text('#writes') };
  click('#other');
  await until(() => text('#box') === '3 × 3', 'the different value drawn');
  click('#same');
  await sleep(50);
  const saw = { same, draws: text('#draws'), writes: text('#writes'), frozen: text('#frozen') };
  return { ok: same.draws === '1' && same.writes === '3' && saw.draws === '2' && saw.writes === '5' && saw.frozen === 'true', ...saw };
}
