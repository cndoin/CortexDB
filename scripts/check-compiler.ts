import { compile, similarity, estimateTokens } from "../src/engine/compiler.js";

const mk = (id: string, content: string) => ({
  node: {
    id,
    content,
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
  },
  score: 1,
  rawScore: 1,
  seedScore: 0,
  activity: 1,
  via: "seed" as const,
});

const ranked = Array.from({ length: 30 }, (_, i) =>
  mk(
    `n${i}`,
    `Memory number ${i} records a detailed configuration decision together with its ` +
      `rationale, the affected service, the rollout date and the person who approved it, ` +
      `plus the rollback steps and the monitoring signal that proves the change landed.`
  )
);

console.log(`each memory is ~${estimateTokens(ranked[0].node.content)} tokens`);
console.log(`similarity(n0,n1) = ${similarity(ranked[0].node.content, ranked[1].node.content).toFixed(4)}`);
console.log(`similarity(n0,n5) = ${similarity(ranked[0].node.content, ranked[5].node.content).toFixed(4)}`);

const r = compile(ranked, { maxTokens: 220 });
console.log(`\npacked items: ${r.blocks.reduce((s, b) => s + b.items.length, 0)}`);
console.log(`omitted:     ${r.omitted.length}  ${JSON.stringify(r.omitted.map((o) => o.id))}`);
console.log(`deduplicated: ${r.deduplicated.length}  ${JSON.stringify(r.deduplicated)}`);
console.log(`tokens: ${r.tokens}/${r.maxTokens}`);
console.log(`\ntext:\n${r.text.slice(0, 400)}`);
