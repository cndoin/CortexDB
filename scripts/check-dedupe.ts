import { similarity } from "../src/engine/compiler.js";

const a =
  "The database migration procedure was revised after the 0th incident: it now requires " +
  "an explicit approval step, a two-person review, a documented rollback path and a " +
  "monitoring check that fires within five minutes of the change landing.";

const b =
  "The cache invalidation procedure was revised after the 1th incident: it now requires " +
  "an explicit approval step, a two-person review, a documented rollback path and a " +
  "monitoring check that fires within five minutes of the change landing.";

const c = "The billing timeout is set to ninety seconds after revision 3.";
const d = "The gateway rate limit is set to thirty seconds after revision 3.";

console.log(`template pair (different subject): ${similarity(a, b).toFixed(4)}`);
console.log(`short factual pair:                ${similarity(c, d).toFixed(4)}`);

// Tokenise and show which tokens dominate.
const tok = (t: string) =>
  String(t).toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").filter((x) => x.length > 1);

const ta = new Set(tok(a));
const tb = new Set(tok(b));
const shared = [...ta].filter((x) => tb.has(x));
const only = [...ta].filter((x) => !tb.has(x));

console.log(`\na has ${ta.size} tokens, b has ${tb.size}, shared ${shared.length}`);
console.log(`shared: ${shared.join(" ")}`);
console.log(`only in a: ${only.join(" ")}`);
