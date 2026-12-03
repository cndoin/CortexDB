import { indexCorpus, buildTransitions, solve } from "../src/engine/tc-synppr.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";

const n = (id: string) => ({
  id,
  content: "",
  valid_from: "2026-01-01T00:00:00Z",
  invalidated_at: null,
  source_authority: "AI_INFERRED" as const,
  alpha: 0.6,
  validation_count: 0,
  last_activated_at: "2026-01-01T00:00:00Z",
  is_guardrail: false,
  session_id: "",
  topic: "",
  created_commit: 0,
});

const corpus = indexCorpus(
  [n("a"), n("b"), n("c")],
  [
    { id: 0, from_id: "a", to_id: "b", kind: "CAUSED_BY", weight: 1, coactivation_count: 0 },
    { id: 0, from_id: "b", to_id: "c", kind: "CAUSED_BY", weight: 1, coactivation_count: 0 },
  ]
);

const plan = buildTransitions(corpus, DEFAULT_CONFIG);
const result = solve(plan, new Map([["a", 0.8], ["b", 0.2]]), ["a", "b", "c"], DEFAULT_CONFIG);

let total = 0;
for (const v of result.ranks.values()) total += v;

console.log(`iterations=${result.iterations} converged=${result.converged}`);
console.log(`total=${total.toFixed(12)}`);
console.log(`residual=${result.residual.toExponential(3)}`);

// Show the residual decay so the convergence behaviour is visible rather than asserted.
const frames = solve(plan, new Map([["a", 0.8], ["b", 0.2]]), ["a", "b", "c"], {
  ...DEFAULT_CONFIG,
  maxIterations: 20,
  tolerance: 0,
});
console.log(`\nwith tolerance 0 it ran ${frames.iterations} iterations, residual ${frames.residual.toExponential(3)}`);
