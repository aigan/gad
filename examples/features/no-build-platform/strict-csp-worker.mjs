// The module worker of strict-csp.mjs: it imports the demo's round trip, which imports gad/,
// runs it where there is no document, and posts what the reader saw back to the page.
import { round_trip } from './strict-csp.mjs';

postMessage(round_trip());
