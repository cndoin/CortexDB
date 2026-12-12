import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { route } from "../src/engine/router.js";
import { listCandidates, reviewCandidate, submitCandidate } from "../src/storage/candidate-review.js";
import { applyRouteFeedback, recordRouteFeedback } from "../src/storage/route-feedback.js";
import { MemoryService } from "../src/storage/service.js";

test("candidate evidence gates promotion and pending text is encrypted", () => {
  const now = Date.now();
  const service = new MemoryService({ dbPath: ":memory:", encryptionKey: randomBytes(32) });
  try {
    assert.deepEqual(listCandidates(service, "pending", "", 10), { entries: [], next: null });
    assert.throws(() => reviewCandidate(service, randomUUID(), "reject", {}, now), /submitted candidates/);
    const request_id = randomUUID();
    const content = "The dashboard refresh interval is thirty seconds.";
    assert.throws(() => submitCandidate(service, { request_id: "invalid", content }, now), /UUID/);
    const candidate = submitCandidate(service, { request_id, content, provenance: "test", topic: "dashboard" }, now);
    assert.equal(submitCandidate(service, { request_id, content, provenance: "test", topic: "dashboard" }, now + 1).created, false);
    assert.throws(() => submitCandidate(service, { request_id, content }, now), /different review submission/);
    const cell = service.store.db.prepare("SELECT payload FROM candidate_review WHERE id = ?").pluck().get(candidate.id);
    assert.equal(typeof cell, "string");
    assert.ok(!(cell as string).includes(content));
    assert.equal(reviewCandidate(service, candidate.id, "approve", {}, now).state, "pending");
    assert.throws(() => reviewCandidate(service, candidate.id, "approve", { evidence: [null] }, now), /evidence record/);
    assert.throws(() => reviewCandidate(service, candidate.id, "approve", {
      evidence: [{ kind: "test", ref: "dashboard-refresh.spec.ts", at: new Date(now + 1).toISOString() }],
    }, now), /no later than now/);
    const approved = reviewCandidate(service, candidate.id, "approve", {
      evidence: [{ kind: "test", ref: "dashboard-refresh.spec.ts" }],
    }, now);
    assert.equal(approved.state, "approved");
    assert.equal(service.store.getNode(approved.node_id!)?.content, content);
    assert.equal(reviewCandidate(service, candidate.id, "approve", {}, now).node_id, approved.node_id);
    assert.throws(() => reviewCandidate(service, candidate.id, "reject", {}, now), /different decision/);
    assert.equal(Object.hasOwn(listCandidates(service, "approved", "", 1).entries[0], "content"), false);
  } finally {
    service.close();
  }
});

test("project feedback deduplicates votes and applies a bounded route adjustment", () => {
  const service = new MemoryService({ dbPath: ":memory:" });
  try {
    const now = Date.now();
    const query = "Where is the dashboard configuration?";
    const seed = () => route(query, { now, nodeCount: 20, edgeCount: 0, hasEmbedder: false }, { force: "lexical" });
    const control = seed();
    const path = control.paths.find(({ path }) => path === "lexical")!;
    applyRouteFeedback(service.store.db, control);
    const record = (requestId: string, helpful: boolean) =>
      recordRouteFeedback(service.store.db, { query, requestId, path: "lexical", helpful, now });
    for (let vote = 0; vote < 5; vote++) assert.equal(record(String(vote), true).recorded, true);
    assert.equal(record("0", true).recorded, false);
    assert.throws(() => record("0", false), /different routing feedback/);
    const adjusted = seed();
    applyRouteFeedback(service.store.db, adjusted);
    const weight = adjusted.paths.find(({ path }) => path === "lexical")!.weight;
    assert.ok(weight > path.weight && weight < 1.25 * path.weight);
  } finally {
    service.close();
  }
});
