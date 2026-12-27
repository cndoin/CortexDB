export type ReviewState = "pending" | "approved" | "rejected";
export type ReviewEntry = {
  id: string; state: ReviewState; node_id: string | null; created_at: string; reviewed_at?: string | null; content?: string;
  task?: { runtime?: Record<string, string>; id: string; stage: string };
  provenance?: string; evidence?: { kind: string; ref: string; at: string }[];
};

type ObjectRecord = Record<string, unknown>;
function record(value: unknown): value is ObjectRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function uuid(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
}
function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
function instant(value: unknown): value is string {
  return nonempty(value) && Number.isFinite(Date.parse(value));
}
function entry(value: unknown, state: ReviewState): value is ReviewEntry {
  if (!record(value) || !uuid(value.id) || value.state !== state ||
      !instant(value.created_at) || !(value.node_id === null || nonempty(value.node_id))) return false;
  if (state === "pending" && (!nonempty(value.content) || value.node_id !== null)) return false;
  if (state !== "pending" && Object.hasOwn(value, "content")) return false;
  if (state === "rejected" && value.node_id !== null) return false;
  if (value.provenance !== undefined && typeof value.provenance !== "string") return false;
  if (value.evidence !== undefined && (!Array.isArray(value.evidence) || value.evidence.some(item =>
    !record(item) || !["test", "commit", "user", "runtime"].includes(String(item.kind)) ||
    !nonempty(item.ref) || !instant(item.at)))) return false;
  if (value.task !== undefined && (!record(value.task) || !uuid(value.task.id) ||
    !["plan", "outcome", "failure", "cause", "fix", "verification"].includes(String(value.task.stage)) ||
    (value.task.runtime !== undefined && (!record(value.task.runtime) ||
    Object.values(value.task.runtime).some(pin => typeof pin !== "string"))))) return false;
  return true;
}

export function candidatePage(value: unknown, state: ReviewState, after: string):
    {entries: ReviewEntry[]; next: string | null} | null {
  if (!record(value) || !Array.isArray(value.entries) || value.entries.length > 25 ||
      !(value.next === null || uuid(value.next))) return null;
  const entries: ReviewEntry[] = [];
  let previous = after;
  for (const item of value.entries) {
    if (!entry(item, state) || item.id <= previous) return null;
    entries.push(item);
    previous = item.id;
  }
  if (value.next !== null && (entries.length !== 25 || value.next !== previous)) return null;
  return {entries, next: value.next};
}

export function candidateDecision(value: unknown, id: string, decision: "approve" | "reject"):
    {status: "saved"} | {status: "pending"; reason: string; reasonCode?: string} | null {
  if (!record(value) || value.id !== id) return null;
  if (decision === "approve" && value.state === "pending" && nonempty(value.reason) && value.node_id === null) {
    return {status:"pending", reason:value.reason, ...(typeof value.reason_code === "string" && {reasonCode:value.reason_code})};
  }
  const expected = decision === "approve" ? "approved" : "rejected";
  if (!entry(value, expected) || !instant(value.reviewed_at) ||
      (decision === "approve" && !nonempty(value.node_id))) return null;
  return {status:"saved"};
}
