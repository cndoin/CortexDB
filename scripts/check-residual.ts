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

function run(label: string, nodeIds: string[], edges: { from: string; to: string; kind: "CAUSED_BY" | "SUPPORTS" }[]) {
  const byId = new Map(nodeIds.map((id) => [id, n(id)]));
  const corpus = indexCorpus(
    nodeIds.map((id) => byId.get(id)!),
    edges.map((e, i) => ({
      id: i,
      from_id: e.from,
      to_id: e.to,
      kind: e.kind,
      weight: 1,
      coactivation_count: 0,
    }))
  );
  const plan = buildTransitions(corpus, DEFAULT_CONFIG);

  console.log(`\n=== ${label}`);
  console.log(`  dangling: ${[...plan.dangling].join(",") || "(none)"}`);
  for (const [id, list] of plan.transitions) {
    console.log(`  ${id} -> ${JSON.stringify(list)}`);
  }

  // Run with tolerance 0 and a large cap to see the real decay curve.
  const result = solve(plan, new Map([[nodeIds[0], 1]]), nodeIds, {
    ...DEFAULT_CONFIG,
    maxIterations: 100,
    tolerance: 0,
  });
  console.log(`  with 100 iterations: residual=${result.residual.toExponential(3)} iterations=${result.iterations}`);
}

run("chain a->b->c", ["a", "b", "c"], [
  { from: "a", to: "b", kind: "CAUSED_BY" },
  { from: "b", to: "c", kind: "CAUSED_BY" },
]);

run("cycle a<->b", ["a", "b"], [
  { from: "a", to: "b", kind: "SUPPORTS" },
  { from: "b", to: "a", kind: "SUPPORTS" },
]);
