import { createHash, randomUUID } from "node:crypto";
import { canPromote, freshEvidence, promotedAlpha, type CapturedCandidate, type Evidence } from "../engine/learning.js";
import { extractAssertion, valuesCompatible } from "../engine/conflict.js";
import { makeNode, nodeFromRow } from "../engine/node.js";
import { screenForStorage } from "../engine/redact.js";
import { decryptText, encryptText } from "./encryption.js";
import type { MemoryService } from "./service.js";
import { CandidateDecisionConflict } from "./operation-errors.js";
import { canonicalInstant } from "../engine/temporal.js";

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
    // Validate the original caller timestamp before Date.parse can roll an
    // impossible date forward or interpret a zone-less clock in the host TZ.
    let when = now;
    if (at !== undefined) {
      when = NaN;
      if (typeof at === "string") {
        try { when = Date.parse(canonicalInstant(at)); } catch { /* preserve the evidence-specific refusal below */ }
      }
    }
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
  const task = taskReference(input.task_id, input.task_stage);
  const pins = runtimePins(input.runtime);
  if (pins && !task) throw new Error("runtime requires task_id and task_stage");
  if (pins && task) task.runtime = pins;
  // Omitted timestamps are normalized for retry comparison without losing the
  // original timestamp used by the reviewer on an actual submission.
  const original = input.evidence as Partial<Evidence>[] | undefined;
  const stableEvidence = evidence.map(({ kind, ref, at }, index) => ({ kind, ref, at: original?.[index]?.at === undefined ? null : at }));
  const key = service.store.encryptionKeyForLedger;
  const material = JSON.stringify({ content, provenance, topic, evidence: stableEvidence, task });
  const fingerprint = createHash("sha256").update(material).digest("hex");
  const payload = JSON.stringify({ content, provenance, topic, evidence, task });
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

function decode(service: MemoryService, row: Entry): { content?: string; provenance?: string; topic?: string; task?: TaskReference; approved_digest?: string; evidence: Evidence[] } {
  const key = service.store.encryptionKeyForLedger;
  return JSON.parse(key ? decryptText(row.payload!, key) : row.payload!);
}

export function listCandidates(service: MemoryService, state: State, after: string, limit: number) {
  if (!tableExists(service)) return { entries: [], next: null };
  const rows = service.store.db.prepare("SELECT * FROM candidate_review WHERE state = ? AND id > ? ORDER BY id LIMIT ?")
    .all(state, after, limit + 1) as Entry[];
  const entries = rows.slice(0, limit).map(row => {
    if (!row.payload) return summary(row);
    const payload = decode(service, row);
    if (row.state === "approved") {
      return { ...summary(row), evidence: payload.evidence, ...(payload.task && { task: payload.task }) };
    }
    return { ...summary(row), ...payload };
  });
  return { entries, next: rows.length > limit ? entries.at(-1)!.id : null };
}

/** A candidate captured before a newer, incompatible user-stated configuration
 * should not be promoted just because an old test is within the age window.
 * Use the existing conservative assertion parser, not similarity guessing. Scope
 * this gate to general memory: runtime/task-specific evidence has a separate scope.
 * A fresh user reference can approve keeping a disputed assertion; it never
 * replaces or invalidates the authoritative fact by itself.
 */
function newerAuthoritativeConflict(
  service: MemoryService, entry: Entry, content: string, topic: string, evidence: Evidence[], now: number,
): boolean {
  const assertion = extractAssertion(makeNode({ id: entry.id, content, topic }));
  if (!assertion) return false;
  const instant = new Date(now).toISOString();
  const rows = service.store.db.prepare(`SELECT id, recorded_at FROM memory_nodes
    WHERE source_authority='USER_STATED' AND invalidated_at IS NULL AND archived_at IS NULL
      AND recorded_at > ? AND recorded_at <= ? AND valid_from <= ?
      AND (valid_to IS NULL OR valid_to > ?) AND session_id NOT LIKE 'scoped-task:%'
      AND session_id NOT LIKE 'task:%'`).iterate(entry.created_at, instant, instant, instant) as Iterable<{id:string;recorded_at:string}>;
  for (const row of rows) {
    const node = service.store.getNode(row.id);
    if (!node) continue;
    const other = extractAssertion(nodeFromRow(node as unknown as Record<string, unknown>));
    if (!other || other.subject !== assertion.subject || valuesCompatible(assertion, other).compatible) continue;
    if (!evidence.some(item => item.kind === "user" && freshEvidence(item, now) &&
        Date.parse(item.at) >= Date.parse(row.recorded_at))) return true;
  }
  return false;
}

export function reviewCandidate(service: MemoryService, id: string, decision: "approve" | "reject", input: Record<string, unknown>, now: number) {
  if (!tableExists(service)) throw new Error("Candidate ID is not one of the submitted candidates.");
  const db = service.store.db;
  return db.transaction(() => {
    const entry = db.prepare("SELECT * FROM candidate_review WHERE id = ?").get(id) as Entry | undefined;
    if (!entry) throw new Error("Candidate ID is not one of the submitted candidates.");
    if (entry.state !== "pending") {
      // Do not misrepresent damaged persisted state as a final rejection or
      // a user conflict. It is a storage failure and remains a server error.
      if (entry.state !== "approved" && entry.state !== "rejected") {
        throw new Error("Invalid candidate review state");
      }
      const same = decision === (entry.state === "approved" ? "approve" : "reject");
      if (!same) throw new CandidateDecisionConflict();
      return summary(entry);
    }
    let node_id: string | null = null;
    let commit: { id: number; hash: string } | undefined;
    let receipt: string | null = null;
    if (decision === "approve") {
      const { content, provenance, topic, evidence, task } = decode(service, entry);
      if (!content || !provenance || topic === undefined) throw new Error("Incomplete pending candidate");
      const candidate: CapturedCandidate = {
        id, content, provenance, captured_at: entry.created_at,
        digest: "", confidence: 0.5, because: "review submission", state: "candidate",
        established_by: input.evidence === undefined ? evidence : evidenceFor(input.evidence, now),
      };
      const verdict = canPromote(candidate, { now });
      if (!verdict.promote) return { ...summary(entry), reason: verdict.reason };
      if (!task && newerAuthoritativeConflict(service, entry, content, topic, candidate.established_by, now)) {
        return { ...summary(entry), reason_code: "newer_authoritative_conflict", reason: "Newer user-stated memory contradicts this candidate; supply a fresh user confirmation or reject it." };
      }
      // Retain only the evidence actually used by the reviewer, never the draft text.
      const key = service.store.encryptionKeyForLedger;
      const written = service.upsert({ content, topic, session_id: task && (task.runtime ? "scoped-task:" : "task:") + task.id, inferredAlpha: promotedAlpha(candidate) });
      const approved_digest = task && createHash("sha256").update(written.node.content).digest("hex");
      const payload = JSON.stringify({ evidence: candidate.established_by, task, approved_digest });
      receipt = key ? encryptText(payload, key) : payload;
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

export const TASK_STAGES = ["plan", "outcome", "failure", "cause", "fix", "verification"] as const;
type RuntimePins = Partial<Record<"os" | "arch" | "engine" | "version", string>>;

export function runtimePins(input: unknown): RuntimePins | undefined {
  if (input === undefined) return undefined;
  const fields = ["os", "arch", "engine", "version"];
  if (!input || typeof input !== "object" || Array.isArray(input) || !Object.keys(input).length ||
      Object.entries(input).some(([k,v]) => !fields.includes(k) || typeof v !== "string" || !/^[a-z0-9][a-z0-9._+-]{0,63}$/i.test(v))) {
    throw new Error("runtime requires exact os, arch, engine or version identifiers");
  }
  const pins = Object.fromEntries(Object.entries(input).sort()) as RuntimePins;
  if (pins.version && !pins.engine) throw new Error("runtime version requires engine");
  return pins;
}

export type TaskReference = { runtime?: RuntimePins; id: string; stage: typeof TASK_STAGES[number] };

function taskId(value: unknown) {
  if (typeof value !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)) {
    throw new Error("task_id must be a UUID");
  }
  return value.toLowerCase();
}

export function taskReference(id: unknown, stage: unknown): TaskReference | undefined {
  if (id === undefined && stage === undefined) return undefined;
  if (!TASK_STAGES.includes(stage as TaskReference["stage"])) {
    throw new Error("task_stage must be one of " + TASK_STAGES.join(", "));
  }
  return { id: taskId(id), stage: stage as TaskReference["stage"] };
}

/** Read inside the consolidation transaction. Never include evidence or fact text in logs. */
export function auditTaskReviews(service: MemoryService, now: number) {
  const report = { checked: 0, stale: 0, changed: 0, examples: [] as { node_id: string; reason: "changed" | "stale" }[] };
  if (!tableExists(service)) return report;
  const instant = new Date(now).toISOString();
  const rows = service.store.db.prepare(`SELECT c.*, n.session_id FROM candidate_review c
    JOIN memory_nodes n ON n.id = c.node_id
    WHERE c.state = 'approved' AND c.payload IS NOT NULL
      AND n.archived_at IS NULL AND n.invalidated_at IS NULL AND n.recorded_at <= ?
      AND n.valid_from <= ? AND (n.valid_to IS NULL OR n.valid_to > ?)
    ORDER BY c.created_at, c.id`).iterate(instant, instant, instant) as Iterable<Entry & { session_id: string }>;
  for (const row of rows) {
    const { task, approved_digest, evidence } = decode(service, row);
    if (!task) continue;
    report.checked++;
    const node_id = row.node_id!;
    const expected = (task.runtime ? "scoped-task:" : "task:") + task.id;
    const changed = row.session_id !== expected ||
      approved_digest !== createHash("sha256").update(String(service.store.getNode(node_id)!.content)).digest("hex");
    if (!changed && evidence.some(item => freshEvidence(item, now))) continue;
    const reason = changed ? "changed" : "stale";
    report[reason]++;
    if (report.examples.length < 100) report.examples.push({ node_id, reason });
  }
  return report;
}

/** Session names alone never establish approval. Only return current facts with matching receipts. */
export function taskHistory(service: MemoryService, input: Record<string, unknown>, now: number) {
  const id = taskId(input.task_id);
  const runtime = runtimePins(input.runtime);
  const after = input.after_commit ?? 0;
  const limit = input.limit ?? 25;
  if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0 ||
      typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("Task history requires a nonnegative after_commit and a limit from 1 to 100");
  }
  const entries: { node_id: string; stage: TaskReference["stage"]; content: string; commit_id: number; reviewed_at: string }[] = [];
  if (!tableExists(service)) return { task_id: id, entries, next: null };
  const db = service.store.db;
  return db.transaction(() => {
    const instant = new Date(now).toISOString();
    // Task history reads approved rows directly, outside the search index.
    // Use this same SQLite snapshot for Studio visibility and pagination.
    const paused = service.store.pausedSessions();
    const rows = db.prepare(`SELECT c.*, n.created_commit, n.session_id FROM memory_nodes n
      JOIN candidate_review c ON c.node_id = n.id
      WHERE n.session_id IN (?, ?) AND n.created_commit > ? AND n.archived_at IS NULL AND n.invalidated_at IS NULL
        AND n.valid_from <= ? AND (n.valid_to IS NULL OR n.valid_to > ?) AND n.recorded_at <= ?
        AND c.state = 'approved' AND c.payload IS NOT NULL
      ORDER BY n.created_commit, n.id`).iterate("task:" + id, "scoped-task:" + id, after, instant, instant, instant) as Iterable<Entry & { created_commit: number; session_id: string }>;
    for (const row of rows) {
      if (paused.has(row.session_id)) continue;
      const { task, approved_digest, evidence } = decode(service, row);
      if (task?.id !== id || row.session_id !== (task.runtime ? "scoped-task:" : "task:") + id) continue;
      if (task.runtime && Object.entries(task.runtime).some(([key,value]) =>
        runtime?.[key as keyof RuntimePins] !== value)) continue;
      if (!evidence.some(item => freshEvidence(item, now))) continue;
      const node = service.store.getNode(row.node_id!)!;
      // A correction may retain the same ID and session. Approval covers the reviewed text only.
      if (approved_digest !== createHash("sha256").update(String(node.content)).digest("hex")) continue;
      if (entries.length === limit) return { task_id: id, entries, next: entries.at(-1)!.commit_id };
      entries.push({ node_id: row.node_id!, stage: task.stage, content: String(node.content),
        commit_id: row.created_commit, reviewed_at: row.reviewed_at! });
    }
    return { task_id: id, entries, next: null };
  })();
}
