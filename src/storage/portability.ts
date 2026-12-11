/**
 * Portable export and import (module 18: data portability).
 *
 * WHY THIS EXISTS. A memory engine that cannot hand your data back is a memory engine that holds it hostage. The
 * user's data includes not just the facts but WHEN each was true, when it was learned, what replaced what, and
 * how confident the store was -- because without those, an import cannot preserve the answers the export gave.
 *
 * THREE DESIGN DECISIONS, each of which a naive exporter gets wrong:
 *
 *   1. TWO CLOCKS, BOTH CARRIED. An exporter that writes `content` and `created_at` produces a file that cannot
 *      restore history. `valid_from`/`valid_to` and `recorded_at`/`invalidated_at` are all required for an import
 *      to reproduce `asOf` answers, and a missing one is a silent quality loss rather than an error.
 *
 *   2. IDS AND EDGES PRESERVED. Redirect chains are the reason a question phrased in old vocabulary still works.
 *      Exporting facts without their `REPLACED_BY` edges produces a JSONL file that imports cleanly and then
 *      cannot answer half the questions the original could.
 *
 *   3. VERSIONED FORMAT WITH A REFUSAL. `format` and `version` are written, and an import refuses a version it
 *      does not know rather than guessing at the shape. A portability format that silently mis-reads a newer file
 *      is worse than one that says "I do not understand this".
 *
 * WHAT IT DELIBERATELY OMITS. The commit ledger and the embedding cache. The ledger describes how the data got
 * here in THIS database, which is not portable meaningfully -- commit ids are local, and replaying a foreign
 * ledger would corrupt rollback. The embedding cache is derivable from the content plus the model, and carrying
 * it would tie the file to one model version.
 */

import type { MemoryEdge, MemoryNode } from "../engine/types.js";

export const EXPORT_FORMAT = "cortexdb-export";
export const EXPORT_VERSION = 1;

/** One exported fact. Every field needed to answer the same questions after import. */
export interface ExportedNode {
  id: string;
  content: string;
  valid_from: string;
  valid_to: string | null;
  recorded_at: string;
  invalidated_at: string | null;
  archived_at?: string;
  source_authority: string;
  alpha: number;
  validation_count: number;
  last_activated_at: string;
  is_guardrail: boolean;
  session_id: string;
  topic: string;
  memory_type: string;
}

/**
 * One exported edge.
 *
 * MEASURED: `MemoryEdge` carries no timestamps -- an edge is a relationship the store holds, not a fact with its
 * own validity. So the export carries the weight and the co-activation count, which are what the transition matrix
 * actually reads. My first version invented `valid_from`/`invalidated_at` fields for edges; the typecheck rejected
 * them, which is the type system doing the job a comment would have failed to do.
 */
export interface ExportedEdge {
  from: string;
  to: string;
  kind: string;
  weight: number;
  coactivation_count: number;
}

export interface ExportDocument {
  format: typeof EXPORT_FORMAT;
  version: typeof EXPORT_VERSION;
  /** When the export was made. Not a fact's clock -- this is about the FILE. */
  exported_at: string;
  /** The engine that produced it, so an importer can report where a mismatch came from. */
  generator: string;
  counts: { nodes: number; edges: number };
  nodes: ExportedNode[];
  edges: ExportedEdge[];
}

/**
 * Read a node into the export shape.
 *
 * A field the source does not have becomes its documented default rather than `undefined`, because a JSON key
 * with `undefined` is dropped by `JSON.stringify` and the importer would then be unable to tell "absent" from
 * "null" -- which for `valid_to` is the difference between "still true" and "not recorded".
 */
export function toExportedNode(node: MemoryNode & { archived_at?: string | null }): ExportedNode {
  return {
    id: String(node.id),
    content: String(node.content ?? ""),
    valid_from: String(node.valid_from),
    valid_to: node.valid_to === null || node.valid_to === undefined ? null : String(node.valid_to),
    recorded_at: String(node.recorded_at ?? node.valid_from),
    invalidated_at:
      node.invalidated_at === null || node.invalidated_at === undefined ? null : String(node.invalidated_at),
    ...(node.archived_at ? { archived_at: node.archived_at } : {}),
    source_authority: String(node.source_authority ?? "AI_INFERRED"),
    alpha: Number(node.alpha ?? 0.6),
    validation_count: Number(node.validation_count ?? 0),
    last_activated_at: String(node.last_activated_at ?? node.valid_from),
    is_guardrail: node.is_guardrail === true,
    session_id: String(node.session_id ?? ""),
    topic: String(node.topic ?? ""),
    memory_type: String(node.memory_type ?? ""),
  };
}

/** Read an edge row into the export shape. */
export function toExportedEdge(edge: MemoryEdge): ExportedEdge {
  return {
    from: String(edge.from_id),
    to: String(edge.to_id),
    kind: String(edge.kind),
    // The stored weight, not just the kind: Hebbian reinforcement raises it above `EDGE_PHI[kind]`, and an export
    // that dropped it would import a graph whose pathways are all back to their base strength -- quietly losing
    // the thing that makes a well-worn route rank higher.
    weight: Number(edge.weight),
    coactivation_count: Number(edge.coactivation_count ?? 0),
  };
}

/** Build the full document. Pure, so an export can be inspected before it is written. */
export function buildExport(
  nodes: (MemoryNode & { archived_at?: string | null })[],
  edges: MemoryEdge[],
  options: { exportedAt: string; generator: string },
): ExportDocument {
  const exportedNodes = nodes.map(toExportedNode);
  const exportedEdges = edges.map(toExportedEdge);
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exported_at: options.exportedAt,
    generator: options.generator,
    counts: { nodes: exportedNodes.length, edges: exportedEdges.length },
    nodes: exportedNodes,
    edges: exportedEdges,
  };
}

/**
 * One line per fact, for JSONL.
 *
 * WHY JSONL AS WELL AS JSON. A single JSON document has to be parsed whole, so a 500 MB export cannot be streamed
 * and cannot be resumed. JSONL can be read line by line, which is the difference between "possible" and "not" for
 * a large store. The tradeoff is that JSONL carries no header, so the caller must write one line of metadata --
 * `jsonlHeader()` provides it, and `parseJsonl` requires it.
 */
export function toJsonlLines(document: ExportDocument): string[] {
  return [
    JSON.stringify({
      format: document.format,
      version: document.version,
      exported_at: document.exported_at,
      generator: document.generator,
      counts: document.counts,
    }),
    ...document.nodes.map((node) => JSON.stringify({ type: "node", ...node })),
    ...document.edges.map((edge) => JSON.stringify({ type: "edge", ...edge })),
  ];
}

/**
 * Parse a JSON document, refusing anything it does not understand.
 *
 * The refusals are the point. A version mismatch, a wrong format tag, or a node without an `id` would each
 * produce a partial import that looks successful -- and a partial import into a production memory is worse than
 * a failed one, because the failure is discovered later by a wrong answer rather than by an exception.
 */
export function parseExport(raw: unknown): ExportDocument {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("import expects a JSON object, not " + (Array.isArray(raw) ? "an array" : typeof raw));
  }
  const doc = raw as Partial<ExportDocument>;

  if (doc.format !== EXPORT_FORMAT) {
    throw new Error(`not a CortexDB export: format is ${JSON.stringify(doc.format)}, expected "${EXPORT_FORMAT}"`);
  }
  if (doc.version !== EXPORT_VERSION) {
    throw new Error(
      `export version ${JSON.stringify(doc.version)} is not readable by this build (which writes version ${EXPORT_VERSION})`,
    );
  }
  if (!Array.isArray(doc.nodes)) throw new Error("export is missing a nodes array");
  if (doc.edges !== undefined && !Array.isArray(doc.edges)) throw new Error("export edges must be an array");

  const nodeIds = new Set<string>();
  for (const [index, node] of doc.nodes.entries()) {
    if (node === null || typeof node !== "object") throw new Error(`nodes[${index}] is not an object`);
    const candidate = node as Partial<ExportedNode>;
    if (typeof candidate.id !== "string" || candidate.id.length === 0) {
      throw new Error(`nodes[${index}] has no id`);
    }
    if (nodeIds.has(candidate.id)) throw new Error(`duplicate node id in export: ${candidate.id}`);
    nodeIds.add(candidate.id);
    if (typeof candidate.content !== "string") {
      // Content is the one field with no sensible default. A fact without text is not a fact, and importing one
      // would create a row that occupies an id and answers nothing.
      throw new Error(`nodes[${index}] (${candidate.id}) has no content string`);
    }
    if (candidate.archived_at !== undefined &&
        (typeof candidate.archived_at !== "string" || !Number.isFinite(Date.parse(candidate.archived_at)) || candidate.is_guardrail)) {
      throw new Error(`nodes[${index}] (${candidate.id}) has invalid archive metadata`);
    }
    if (typeof candidate.valid_from !== "string") {
      // Without a validity start there is no interval, so `asOf` has nothing to compare. Refused rather than
      // defaulted to "now", which would silently rewrite the history being imported.
      throw new Error(`nodes[${index}] (${candidate.id}) has no valid_from`);
    }
  }

  for (const [index, edge] of (doc.edges ?? []).entries()) {
    if (edge === null || typeof edge !== "object") throw new Error(`edges[${index}] is not an object`);
    const candidate = edge as Partial<ExportedEdge>;
    if (typeof candidate.from !== "string" || typeof candidate.to !== "string") {
      throw new Error(`edges[${index}] must name both from and to`);
    }
    // A dangling edge is refused rather than dropped: dropping it would import a store where a redirect chain is
    // broken, and the broken chain is invisible until a question phrased in old vocabulary returns nothing.
    for (const endpoint of [candidate.from, candidate.to]) {
      if (!nodeIds.has(endpoint)) {
        throw new Error(`edges[${index}] references ${endpoint}, which is not in this export's nodes`);
      }
    }
  }

  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exported_at: String(doc.exported_at ?? ""),
    generator: String(doc.generator ?? "unknown"),
    counts: { nodes: doc.nodes.length, edges: (doc.edges ?? []).length },
    nodes: doc.nodes as ExportedNode[],
    edges: (doc.edges ?? []) as ExportedEdge[],
  };
}

/**
 * Parse JSONL that `toJsonlLines` produced.
 *
 * The header is REQUIRED, not optional. A file of bare JSON objects is not a CortexDB export; accepting it would
 * mean a random newline-delimited file imports as a memory store with arbitrary defaults.
 */
export function parseJsonl(text: string): ExportDocument {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) throw new Error("empty import: no header line");

  const header = JSON.parse(lines[0]) as Record<string, unknown>;
  const nodes: ExportedNode[] = [];
  const edges: ExportedEdge[] = [];

  for (const [index, line] of lines.slice(1).entries()) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // The line number in the message is the LINE IN THE FILE, not the index among records: an error that points
      // at the wrong line costs more time than no error.
      throw new Error(`line ${index + 2} is not valid JSON`);
    }
    const type = parsed.type;
    const { type: _discard, ...payload } = parsed;
    if (type === "node") nodes.push(payload as unknown as ExportedNode);
    else if (type === "edge") edges.push(payload as unknown as ExportedEdge);
    else throw new Error(`line ${index + 2} has type ${JSON.stringify(type)}, expected "node" or "edge"`);
  }

  // Hand the assembled document through the same validation the JSON path uses, so the two formats cannot drift
  // in what they accept.
  return parseExport({ ...header, nodes, edges });
}

/**
 * What an import would do, without doing it.
 *
 * A caller importing into a non-empty store needs to know whether the file will collide before it collides. This
 * reports ids that already exist rather than leaving the caller to discover it from a failed write halfway
 * through.
 */
export function planImport(
  document: ExportDocument,
  existingIds: ReadonlySet<string>,
): { toInsert: number; collisions: string[]; edges: number } {
  const collisions = document.nodes.filter((node) => existingIds.has(node.id)).map((node) => node.id);
  return {
    toInsert: document.nodes.length - collisions.length,
    collisions,
    edges: document.edges.length,
  };
}
