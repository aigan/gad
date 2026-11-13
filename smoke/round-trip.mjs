// One reactive round trip on the gad world, shared by the page and the worker.
import { world } from '../gad/engine.mjs';

/** The values a reader saw across one write and one two-write transaction: [1, 2, 4] when the engine works. */
export function roundTrip() {
  const o = world.observable({ n: 1 });
  const seen = [];
  world.repeat(() => seen.push(o.n));
  o.n = 2;
  world.transaction(() => { o.n = 3; o.n = 4; });
  return seen;
}
