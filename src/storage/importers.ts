/**
 * Migration converters for external AI memory systems (module 18).
 *
 * Follows the exact same safety contract as `mem0-import.ts`:
 *   - deterministic SHA-256 node IDs (safe for idempotent re-imports),
 *   - mandatory credential redaction via `screenForStorage`,
 *   - strict owner/project/group isolation (refuses mixed scopes unless filtered),
 *   - imported facts default to `AI_INFERRED` authority rather than `USER_STATED`.
 */

import { createHash } from "node:crypto";
import { screenForStorage } from "../engine/redact.js";
import { canonicalInstant } from "../engine/temporal.js";
import type { MemoryType } from "../engine/memory-types.js";
import { EXPORT_FORMAT, EXPORT_VERSION, type ExportDocument, type ExportedNode } from "./portability.js";

const slugPattern = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const maxRows = 50_000;

function parseIsoTimestamp(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new Error(`Invalid ${label} timestamp: ${String(value)}`);
  }
  return canonicalInstant(Date.parse(value));
}

// ---------------------------------------------------------------------------- Graphiti / Zep

interface GraphitiRecord {
  uuid?: unknown;
  id?: unknown;
  fact?: unknown;
  content?: unknown;
  group_id?: unknown;
  valid_at?: unknown;
  invalid_at?: unknown;
  expired_at?: unknown;
  created_at?: unknown;
}

/**
 * Convert a Graphiti / Zep temporal fact export into a CortexDB ExportDocument,
 * preserving bi-temporal valid/invalid/created instants.
 */
export function convertGraphiti(
  input: unknown,
  options: { source: string; group?: string; observedAt: string },
): { document: ExportDocument; redacted: number; excluded: number } {
  if (!slugPattern.test(options.source)) {
    throw new Error("--source must be a lowercase slug of up to 80 characters");
  }
  const raw =
    input && typeof input === "object" && !Array.isArray(input)
      ? ((input as { facts?: unknown; edges?: unknown }).facts ?? (input as { edges?: unknown }).edges)
      : input;
  if (!Array.isArray(raw) || raw.length > maxRows) {
    throw new Error("Expected a Graphiti array or { facts / edges } array of up to 50,000 records.");
  }

  const records = raw.map((row: unknown, index): GraphitiRecord => {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error(`Invalid Graphiti record at row ${index + 1}.`);
    }
    const entry = row as GraphitiRecord;
    if (entry.group_id != null && typeof entry.group_id !== "string") {
      throw new Error(`Invalid Graphiti group_id at row ${index + 1}.`);
    }
    return entry;
  });

  const groups = new Set(records.map((r) => r.group_id ?? null));
  if (groups.size > 1 && options.group === undefined) {
    throw new Error("The Graphiti export contains multiple group_id scopes. Select one with --group.");
  }

  const nodes: ExportedNode[] = [];
  const ids = new Set<string>();
  let redacted = 0;
  let excluded = 0;

  for (const [index, record] of records.entries()) {
    if (options.group !== undefined && record.group_id !== options.group) {
      excluded++;
      continue;
    }
    const rawId = typeof record.uuid === "string" ? record.uuid : typeof record.id === "string" ? record.id : "";
    const rawText = typeof record.fact === "string" ? record.fact : typeof record.content === "string" ? record.content : "";
    if (!rawId.trim() || rawId.length > 512 || !rawText.trim() || rawText.length > 65_536) {
      throw new Error(`Graphiti row ${index + 1} must contain a uuid/id and fact/content text.`);
    }
    const id =
      "graphiti_" +
      createHash("sha256")
        .update(JSON.stringify([options.source, record.group_id ?? null, rawId]))
        .digest("hex");
    if (ids.has(id)) throw new Error(`Duplicate Graphiti ID at row ${index + 1}.`);
    ids.add(id);

    const recordedAt = record.created_at != null
      ? parseIsoTimestamp(record.created_at, `Graphiti created_at at row ${index + 1}`)
      : options.observedAt;
    const validFrom = record.valid_at != null
      ? parseIsoTimestamp(record.valid_at, `Graphiti valid_at at row ${index + 1}`)
      : recordedAt;
    const invalidSource = record.invalid_at ?? record.expired_at;
    const validTo = invalidSource != null
      ? parseIsoTimestamp(invalidSource, `Graphiti invalid_at at row ${index + 1}`)
      : null;
    if (validTo && Date.parse(validTo) < Date.parse(validFrom)) {
      throw new Error(`Graphiti row ${index + 1} has invalid_at earlier than valid_at.`);
    }

    const screened = screenForStorage(rawText.trim());
    if (screened.redacted) redacted++;

    nodes.push({
      id,
      content: screened.content,
      valid_from: validFrom,
      valid_to: validTo,
      recorded_at: recordedAt,
      invalidated_at: validTo,
      source_authority: "AI_INFERRED",
      alpha: 0.6,
      validation_count: 0,
      last_activated_at: recordedAt,
      is_guardrail: false,
      session_id: "",
      topic: `graphiti/${options.source}`,
      memory_type: "SEMANTIC",
    });
  }

  if (options.group !== undefined && nodes.length === 0) {
    throw new Error("No exported Graphiti facts match the selected group.");
  }

  return {
    document: {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      exported_at: options.observedAt,
      generator: "Graphiti import",
      counts: { nodes: nodes.length, edges: 0 },
      nodes,
      edges: [],
    },
    redacted,
    excluded,
  };
}

// ---------------------------------------------------------------------------- Claude-Mem

interface ClaudeMemRecord {
  id?: unknown;
  title?: unknown;
  text?: unknown;
  narrative?: unknown;
  facts?: unknown;
  project?: unknown;
  type?: unknown;
  created_at?: unknown;
}

function mapClaudeMemType(raw: unknown): MemoryType {
  if (typeof raw !== "string") return "EPISODIC";
  switch (raw.trim().toLowerCase()) {
    case "decision":
    case "architecture":
    case "feature":
    case "discovery":
    case "semantic":
      return "SEMANTIC";
    case "bugfix":
    case "howto":
    case "procedure":
    case "procedural":
    case "refactor":
      return "PROCEDURAL";
    case "rule":
    case "constraint":
    case "policy":
      return "CONSTRAINT";
    case "preference":
    case "profile":
    case "portrait":
      return "PORTRAIT";
    case "working":
    case "todo":
      return "WORKING";
    default:
      return "EPISODIC";
  }
}

/**
 * Convert a Claude-Mem observation export (`{ observations }` or array) into a
 * CortexDB ExportDocument with memory-type mapping and credential redaction.
 */
export function convertClaudeMem(
  input: unknown,
  options: { source: string; project?: string; observedAt: string },
): { document: ExportDocument; redacted: number; excluded: number } {
  if (!slugPattern.test(options.source)) {
    throw new Error("--source must be a lowercase slug of up to 80 characters");
  }
  const raw =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as { observations?: unknown }).observations
      : input;
  if (!Array.isArray(raw) || raw.length > maxRows) {
    throw new Error("Expected a Claude-Mem array or { observations } array of up to 50,000 records.");
  }

  const records = raw.map((row: unknown, index): ClaudeMemRecord => {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error(`Invalid Claude-Mem record at row ${index + 1}.`);
    }
    const entry = row as ClaudeMemRecord;
    if (entry.project != null && typeof entry.project !== "string") {
      throw new Error(`Invalid Claude-Mem project at row ${index + 1}.`);
    }
    return entry;
  });

  const projects = new Set(records.map((r) => r.project ?? null));
  if (projects.size > 1 && options.project === undefined) {
    throw new Error("The Claude-Mem export contains multiple projects. Select one with --project.");
  }

  const nodes: ExportedNode[] = [];
  const ids = new Set<string>();
  let redacted = 0;
  let excluded = 0;

  for (const [index, record] of records.entries()) {
    if (options.project !== undefined && record.project !== options.project) {
      excluded++;
      continue;
    }
    const rawId = typeof record.id === "string" || typeof record.id === "number" ? String(record.id) : "";
    const parts: string[] = [];
    if (typeof record.title === "string" && record.title.trim()) parts.push(record.title.trim());
    if (typeof record.text === "string" && record.text.trim()) parts.push(record.text.trim());
    else if (typeof record.narrative === "string" && record.narrative.trim()) parts.push(record.narrative.trim());
    if (Array.isArray(record.facts)) {
      const factLines = record.facts.filter((f): f is string => typeof f === "string" && f.trim().length > 0);
      if (factLines.length) parts.push(factLines.join(" "));
    }
    const body = parts.join(": ").trim();
    if (!rawId.trim() || rawId.length > 512 || !body || body.length > 65_536) {
      throw new Error(`Claude-Mem row ${index + 1} must contain an id and observation text.`);
    }

    const id =
      "claudemem_" +
      createHash("sha256")
        .update(JSON.stringify([options.source, record.project ?? null, rawId]))
        .digest("hex");
    if (ids.has(id)) throw new Error(`Duplicate Claude-Mem ID at row ${index + 1}.`);
    ids.add(id);

    const knownAt = record.created_at != null
      ? parseIsoTimestamp(record.created_at, `Claude-Mem created_at at row ${index + 1}`)
      : options.observedAt;
    const screened = screenForStorage(body);
    if (screened.redacted) redacted++;
    const memoryType = mapClaudeMemType(record.type);

    nodes.push({
      id,
      content: screened.content,
      valid_from: knownAt,
      valid_to: null,
      recorded_at: knownAt,
      invalidated_at: null,
      source_authority: "AI_INFERRED",
      alpha: 0.6,
      validation_count: 0,
      last_activated_at: knownAt,
      is_guardrail: false,
      session_id: "",
      topic: `claudemem/${options.source}`,
      memory_type: memoryType,
    });
  }

  if (options.project !== undefined && nodes.length === 0) {
    throw new Error("No exported Claude-Mem observations match the selected project.");
  }

  return {
    document: {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      exported_at: options.observedAt,
      generator: "Claude-Mem import",
      counts: { nodes: nodes.length, edges: 0 },
      nodes,
      edges: [],
    },
    redacted,
    excluded,
  };
}
