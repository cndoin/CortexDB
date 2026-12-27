import assert from "node:assert/strict";
import { test } from "node:test";
import { validRetrievalComparison } from "../app/lib/retrieval-comparison.js";

const first = { retrieval_mode: "blended", took_ms: 3, answerability: { verdict: "ANSWERABLE" },
  ranked: [{ id: "a", content: "fact", via: "seed" }] };
const second = { ...first, retrieval_mode: "routed", route: { execution: [{ path: "lexical", status: "completed", candidates: 1 }] } };
const receipt = { asOf: "2026-12-27T13:00:00Z", query: "query", shared: 1, runs: [first, second] };
const valid = (value: unknown) => validRetrievalComparison(value, " query ", "blended", "routed");

test("retrieval comparison reports only the requested query and two internally consistent runs", () => {
  assert.equal(valid(receipt), true);
  for (const malformed of [
    null, {}, { ...receipt, query: "expired query" }, { ...receipt, asOf: "invalid" },
    { ...receipt, shared: 0 }, { ...receipt, runs: [second, first] },
    { ...receipt, runs: [{ ...first, took_ms: NaN }, second] },
    { ...receipt, runs: [{ ...first, answerability: { verdict: "PASS" } }, second] },
    { ...receipt, runs: [{ ...first, ranked: [first.ranked[0], first.ranked[0]] }, second] },
    { ...receipt, runs: [first, { ...second, route: { execution: [{ path: "lexical", status: "ok", candidates: -1 }] } }] },
  ]) assert.equal(valid(malformed), false);
});
