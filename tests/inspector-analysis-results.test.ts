import assert from "node:assert/strict";
import { test } from "node:test";
import { comparisonBounds, validComparison, validConflictReport, validDirectory, validRules, validVerification, verifyDraftError } from "../app/lib/inspection-result.js";

test("read-only verifier refuses stale/malformed 200 receipts rather than painting PASS", () => {
  const rules = [{ id: "one", text: "synthetic rule", severity: "block", enforceable: true }];
  const result = { verdict: "PASS", action: "npm test", enforced: true, interpretation: "No match", skippedScopedRules: 0, notices: [], violations: [], rules };
  assert.equal(validVerification(result, "npm test"), true);
  assert.equal(validVerification(result, "other"), false);
  for (const bad of [{ verdict: "PASS" }, { ...result, violations: null }, { ...result, enforced: "yes" },
    { ...result, rules: [{ id: "one" }] }, { ...result, skippedScopedRules: -1 }]) assert.equal(validVerification(bad, "npm test"), false);
  assert.equal(validRules([]), true);
  assert.equal(validRules(null), false);
  assert.ok(verifyDraftError("   ", {}));
  assert.ok(verifyDraftError("x".repeat(8193), {}));
  assert.ok(verifyDraftError("npm test", { project: "bad scope" }));
  assert.equal(verifyDraftError("npm test", { project: "scope-1" }), undefined);
});

test("comparison validates local dates, explicit response bounds and complete count/array shapes", () => {
  assert.throws(() => comparisonBounds("invalid", ""));
  assert.throws(() => comparisonBounds("2026-07-01T12:00", "2026-06-01T12:00"), /Before/);
  assert.equal(comparisonBounds("", "").size, 0);
  const bounds = comparisonBounds("2026-06-01T12:00", "2026-07-01T12:00");
  const result = { before: bounds.get("before"), after: bounds.get("after"),
    counts: { before: 0, after: 0, added: 0, removed: 0, unchanged: 0, changed: 0 }, added: [], removed: [], unchanged: [], changed: [] };
  assert.equal(validComparison(result, bounds), true);
  assert.equal(validComparison({ ...result, before: "2025-01-01T00:00Z" }, bounds), false);
  assert.equal(validComparison({ ...result, counts: { ...result.counts, added: 1 } }, bounds), false);
  assert.equal(validComparison({ ...result, changed: [null] }, bounds), false);
});

test("a conflict preview must report examined scope; a save must return a real directory revision", () => {
  const report = { examined: 2, conflicts: [], undecided: [], unparsed: ["one"], counts: { critical: 0, warning: 0, info: 0 } };
  assert.equal(validConflictReport(report), true);
  assert.equal(validConflictReport({ conflicts: [] }), false);
  assert.equal(validConflictReport({ ...report, conflicts: [{ subject: "synthetic" }] }), false);
  assert.equal(validDirectory({ revision: 3, entities: [{ id: "alpha", aliases: ["a"] }] }), true);
  assert.equal(validDirectory({ revision: null, entities: [] }), false);
  assert.equal(validDirectory({ revision: 3, entities: [{ id: "alpha", aliases: ["a", 2] }] }), false);
});
