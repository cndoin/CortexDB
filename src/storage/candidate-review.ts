import { createHash, randomUUID } from "node:crypto";
import { canPromote, promotedAlpha, type CapturedCandidate, type Evidence } from "../engine/learning.js";
import { screenForStorage } from "../engine/redact.js";
import { decryptText, encryptText } from "./encryption.js";
import type { MemoryService } from "./service.js";

type State = "pending" | "approved" | "rejected";
type Entry = {
  id: string; request_id: string; fingerprint: string | null; state: State;
  payload: string | null; created_at: string; reviewed_at: string | null; node_id: string | null;
};

function tableExists(service: MemoryService): boolean {
  return Boolean(service.store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='candidate_review' AND type='table'").get());
}

function text(value: unknown, field: string, cap: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > cap) {
    throw new Error(`${field} must be a nonempty string of at most ${cap} characters.`);
  }
  return screenForStorage(value.trim()).content;
}

function evidenceFor(value: unknown, now: number): Evidence[] {
  if (!Array.isArray(value) || value.length > 8) throw new Error("evidence must be an array with at most eight records");
  return value.map((item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Every evidence record must be an object");
    const { kind, ref, at } = item as Partial<Evidence>;
    if (kind !== "test" && kind !== "commit" && kind !== "user" && kind !== "runtime") throw new Error("Invalid evidence kind");
    const when = at === undefined ? now : typeof at === "string" ? Date.parse(at) : NaN;
    if (!Number.isFinite(when) || when > now) throw new Error("Evidence date must be a valid instant no later than now");
    return { kind, ref: text(ref, "evidence.ref", 1024), at: new Date(when).toISOString() };
  });
}

function summary({ id, state, created_at, reviewed_at, node_id }: Entry) {
  return { id, state, created_at, reviewed_at, node_id };
}

export function submitCandidate(service: MemoryService, input: Record<string, unknown>, now: number) {
  const requestId = input.request_id;
  if (typeof requestId !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(requestId)) throw new Error("request_id must be a UUID");
  const content = text(input.content, "content", 16_384);
  const provenance = input.provenance === undefined ? "agent" : text(input.provenance, "provenance", 1024);
  const topic = input.topic === undefined ? "" : text(input.topic, "topic", 256);
  const evidence = evidenceFor(input.evidence ?? [], now);
  // Omitted timestamps are normalized for retry comparison without losing the
  // original timestamp used by the reviewer on an actual submission.
  const original = input.evidence as Partial<Evidence>[] | undefined;
  const stableEvidence = evidence.map(({ kind, ref, at }, index) => ({ kind, ref, at: original?.[index]?.at === undefined ? null : at }));
  const key = service.store.encryptionKeyForLedger;
  const material = JSON.stringify({ content, provenance, topic, evidence: stableEvidence });
  const fingerprint = createHash("sha256").update(material).digest("hex");
  const payload = JSON.stringify({ content, provenance, topic, evidence });
  const db = service.store.db;

  return db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS candidate_review (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, fingerprint TEXT, state TEXT NOT NULL,
      payload TEXT, created_at TEXT NOT NULL, reviewed_at TEXT, node_id TEXT
    );
    CREATE INDEX IF NOT EXISTS candidate_review_state ON candidate_review (state, created_at, id);`);
    const previous = db.prepare("SELECT * FROM candidate_review WHERE request_id = ?").get(requestId.toLowerCase()) as Entry | undefined;
    if (previous) {
      const applied = previous.fingerprint && (key ? decryptText(previous.fingerprint, key) : previous.fingerprint);
      if (applied !== null && applied !== fingerprint) throw new Error("request_id already identifies a different review submission");
      return { ...summary(previous), created: false };
    }
    const pending = db.prepare("SELECT COUNT(*) FROM candidate_review WHERE state='pending'").pluck().get() as number;
    if (pending >= 1000) throw new Error("This project already has 1,000 pending candidates.");
    const entry: Entry = {
      id: randomUUID(), request_id: requestId.toLowerCase(), fingerprint: key ? encryptText(fingerprint, key) : fingerprint, state: "pending",
      payload: key ? encryptText(payload, key) : payload,
      created_at: new Date(now).toISOString(), reviewed_at: null, node_id: null,
    };
    db.prepare(`INSERT INTO candidate_review (id,request_id,fingerprint,state,payload,created_at)
      VALUES (@id,@request_id,@fingerprint,@state,@payload,@created_at)`).run(entry);
    return { ...summary(entry), created: true };
  }).immediate();
}

function decode(service: MemoryService, row: Entry): { content?: string; provenance?: string; topic?: string; evidence: Evidence[] } {
  const key = service.store.encryptionKeyForLedger;
  return JSON.parse(key ? decryptText(row.payload!, key) : row.payload!);
}

export function listCandidates(service: MemoryService, state: State, after: string, limit: number) {
  if (!tableExists(service)) return { entries: [], next: null };
  const rows = service.store.db.prepare("SELECT * FROM candidate_review WHERE state = ? AND id > ? ORDER BY id LIMIT ?")
    .all(state, after, limit + 1) as Entry[];
  const entries = rows.slice(0, limit).map((row) => ({
    ...summary(row), ...(row.payload === null ? {} : row.state === "approved"
      ? { evidence: decode(service, row).evidence }
      : decode(service, row)),
  }));
  return { entries, next: rows.length > limit ? entries.at(-1)!.id : null };
}

export function reviewCandidate(service: MemoryService, id: string, decision: "approve" | "reject", input: Record<string, unknown>, now: number) {
  if (!tableExists(service)) throw new Error("Candidate ID is not one of the submitted candidates.");
  const db = service.store.db;
  return db.transaction(() => {
    const entry = db.prepare("SELECT * FROM candidate_review WHERE id = ?").get(id) as Entry | undefined;
    if (!entry) throw new Error("Candidate ID is not one of the submitted candidates.");
    if (entry.state !== "pending") {
      const same = decision === (entry.state === "approved" ? "approve" : "reject");
      if (!same) throw new Error("Candidate already has a different decision.");
      return summary(entry);
    }
    let node_id: string | null = null;
    let commit: { id: number; hash: string } | undefined;
    let receipt: string | null = null;
    if (decision === "approve") {
      const { content, provenance, topic, evidence } = decode(service, entry);
      if (!content || !provenance || topic === undefined) throw new Error("Incomplete pending candidate");
      const candidate: CapturedCandidate = {
        id, content, provenance, captured_at: entry.created_at,
        digest: "", confidence: 0.5, because: "review submission", state: "candidate",
        established_by: input.evidence === undefined ? evidence : evidenceFor(input.evidence, now),
      };
      const verdict = canPromote(candidate, { now });
      if (!verdict.promote) return { ...summary(entry), reason: verdict.reason };
      // Retain only the evidence actually used by the reviewer, never the draft text.
      const key = service.store.encryptionKeyForLedger;
      const payload = JSON.stringify({ evidence: candidate.established_by });
      receipt = key ? encryptText(payload, key) : payload;
      const written = service.upsert({ content, topic, inferredAlpha: promotedAlpha(candidate) });
      node_id = written.node.id;
      commit = written.commit;
    }
    const state = decision === "approve" ? "approved" : "rejected";
    const reviewed_at = new Date(now).toISOString();
    db.prepare("UPDATE candidate_review SET state=?, reviewed_at=?, node_id=?, payload=?, fingerprint=? WHERE id=?")
      .run(state, reviewed_at, node_id, receipt, receipt ? entry.fingerprint : null, id);
    return { ...summary(entry), state, reviewed_at, node_id, ...(commit && { commit }) };
  }).immediate();
}
