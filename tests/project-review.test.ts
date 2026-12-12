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

import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { rotateKey } from "../src/storage/rotation.js";
import { eraseFacts } from "../src/storage/erase.js";

test("the approval receipt retains only reviewed evidence through key rotation and is erased with the fact", () => {
  const dir = mkdtempSync(join(tmpdir(), "receipt-"));
  const dbPath = join(dir, "db");
  const oldKey = randomBytes(32);
  const newKey = randomBytes(32);
  const now = Date.now();
  let service = new MemoryService({ dbPath, encryptionKey: oldKey });
  try {
    const input = { request_id: randomUUID(), content: "The parser accepts multiline text.",
      evidence: [{ kind: "test", ref: "obsolete.spec.ts" }] };
    const { id } = submitCandidate(service, input, now);
    const evidence = [{ kind: "test", ref: "multiline.spec.ts", at: new Date(now).toISOString() }];
    const result = reviewCandidate(service, id, "approve", { evidence }, now);
    const raw = () => service.store.db.prepare("SELECT payload FROM candidate_review WHERE id=?").pluck().get(id);
    assert.doesNotMatch(String(raw()), /multiline|obsolete/);
    assert.equal(rotateKey(service.store.db, oldKey, newKey).candidates, 1);
    service.close();
    service = new MemoryService({ dbPath, encryptionKey: newKey });
    assert.equal(submitCandidate(service, input, now).created, false);
    const approved = listCandidates(service, "approved", "", 10).entries[0];
    assert.ok("evidence" in approved);
    assert.deepEqual(approved.evidence, evidence);
    assert.equal(Object.hasOwn(approved, "content"), false);
    eraseFacts(service.store.db, [{ id: result.node_id! }], { now, encryptionKey: newKey });
    assert.equal(raw(), null);
    assert.equal(Object.hasOwn(listCandidates(service, "approved", "", 10).entries[0], "evidence"), false);
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
