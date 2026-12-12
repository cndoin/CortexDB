import { createHash } from "node:crypto";
import { screenForStorage } from "../engine/redact.js";
import { canonicalInstant } from "../engine/temporal.js";
import { EXPORT_FORMAT, EXPORT_VERSION, type ExportDocument, type ExportedNode } from "./portability.js";

const sourcePattern = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const maxRows = 50_000;

interface Mem0Record {
  id?: unknown;
  memory?: unknown;
  user_id?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
}

export function convertMem0(
  input: unknown, options: { source: string; user?: string; observedAt: string },
): { document: ExportDocument; redacted: number; excluded: number } {
  if (!sourcePattern.test(options.source)) throw new Error("--source must be a lowercase slug of up to 80 characters");
  const value = input && typeof input === "object" && !Array.isArray(input)
    ? (input as { results?: unknown }).results
    : input;
  if (!Array.isArray(value) || value.length > maxRows) throw new Error("Expected a Mem0 array or results array of up to 50,000 memories.");

  const records = value.map((record: unknown, index): Mem0Record => {
    if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error(`Invalid Mem0 record at row ${index + 1}.`);
    const entry = record as Mem0Record;
    if (entry.user_id != null && typeof entry.user_id !== "string") {
      throw new Error(`Invalid Mem0 user at row ${index + 1}.`);
    }
    return entry;
  });
  const owners = new Set(records.map(({ user_id }) => user_id ?? null));
  if (owners.size > 1 && options.user === undefined) {
    throw new Error("The export contains multiple owner scopes. Select one with --user and import it into its project database.");
  }

  const nodes: ExportedNode[] = [];
  const ids = new Set<string>();
  let redacted = 0;
  let excluded = 0;
  for (const [index, record] of records.entries()) {
    if (options.user !== undefined && record.user_id !== options.user) {
      excluded++;
      continue;
    }
    if (typeof record.id !== "string" || !record.id.trim() || record.id.length > 512 ||
        typeof record.memory !== "string" || !record.memory.trim() || record.memory.length > 65536) {
      throw new Error(`Mem0 row ${index + 1} must contain an ID and memory text.`);
    }
    const id = "mem0_" + createHash("sha256")
      .update(JSON.stringify([options.source, record.user_id ?? null, record.id])).digest("hex");
    if (ids.has(id)) throw new Error(`Duplicate Mem0 ID at row ${index + 1}.`);
    ids.add(id);
    const timestamps = [record.created_at, record.updated_at].filter((value) => value != null);
    if (timestamps.some((value) => typeof value !== "string" ||
        !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value) || !Number.isFinite(Date.parse(value)))) {
      throw new Error(`Invalid Mem0 timestamp at row ${index + 1}.`);
    }
    // A current import has no earlier version text. The latest source timestamp
    // is the earliest time we can assign the supplied text without inventing history.
    const knownAt = timestamps.length ? canonicalInstant(Math.max(...timestamps.map((value) => Date.parse(value as string)))) : options.observedAt;
    const screened = screenForStorage(record.memory.trim());
    if (screened.redacted) redacted++;
    nodes.push({
      id, content: screened.content,
      valid_from: knownAt, valid_to: null, recorded_at: knownAt, invalidated_at: null,
      source_authority: "AI_INFERRED", alpha: 0.6, validation_count: 0, last_activated_at: knownAt,
      is_guardrail: false, session_id: "", topic: `mem0/${options.source}`, memory_type: "SEMANTIC",
    });
  }
  if (options.user !== undefined && !nodes.length) throw new Error("No exported memories match the selected user.");
  return {
    document: {
      format: EXPORT_FORMAT, version: EXPORT_VERSION, exported_at: options.observedAt,
      generator: "Mem0 import", counts: { nodes: nodes.length, edges: 0 }, nodes, edges: [],
    },
    redacted,
    excluded,
  };
}
