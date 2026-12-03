/**
 * Property check: the compiler must never exceed its budget, at any budget.
 *
 * A single test at one budget only proves the ceiling holds at that value. This sweeps
 * budgets from tiny to large and asserts the invariant at every one, which is the shape of
 * the guarantee the compiler actually makes.
 */
import { compile, estimateTokens } from "../src/engine/compiler.js";

const subjects = [
  "database migration", "cache invalidation", "queue backpressure", "auth token rotation",
  "CDN purge policy", "cron scheduling", "feature flag rollout", "log sampling",
  "connection pool sizing", "TLS certificate renewal", "shard rebalancing",
  "backup verification", "rate limit tuning", "index maintenance", "dead letter handling",
];

const ranked = subjects.map((subject, i) => ({
  node: {
    id: `n${i}`,
    content:
      `The ${subject} procedure was revised after the ${i}th incident: it now requires an ` +
      `explicit approval step, a two-person review, a documented rollback path and a ` +
      `monitoring check that fires within five minutes of the change landing.`,
    valid_from: "2026-01-01T00:00:00Z",
    invalidated_at: null,
    source_authority: "AI_INFERRED" as const,
    alpha: 0.6,
    validation_count: 0,
    last_activated_at: "2026-01-01T00:00:00Z",
    is_guardrail: i === 0,
    session_id: "",
    topic: "",
    created_commit: 0,
  },
  score: 1 - i * 0.01,
  rawScore: 1 - i * 0.01,
  seedScore: 0,
  activity: 1,
  via: "seed" as const,
}));

let failures = 0;
let checked = 0;

for (const budget of [10, 20, 40, 60, 80, 100, 120, 160, 200, 300, 500, 800, 1200, 2000]) {
  const result = compile(ranked, { maxTokens: budget });
  const actual = estimateTokens(result.text);
  const packed = result.blocks.reduce((sum, block) => sum + block.items.length, 0);
  checked++;

  const ok = actual <= budget;
  if (!ok) failures++;

  console.log(
    `${ok ? "ok  " : "FAIL"} budget=${String(budget).padStart(5)}  used=${String(actual).padStart(5)}  packed=${String(packed).padStart(2)}  omitted=${String(result.omitted.length).padStart(2)}  reported=${result.tokens}`
  );

  // The reported count must match the document it describes.
  if (result.tokens !== actual) {
    console.log(`     MISMATCH: reported ${result.tokens}, actual ${actual}`);
    failures++;
  }
}

console.log(`\n${checked} budgets checked, ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
