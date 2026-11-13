// The module-worker half of the smoke: the same round trip, posted back to the page.
import { roundTrip } from './round-trip.mjs';

try {
  postMessage({ ok: true, seen: roundTrip() });
} catch (e) {
  postMessage({ ok: false, error: String(e?.stack ?? e) });
}
