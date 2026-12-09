/**
 * One place that turns a stored row into a domain node.
 *
 * This exists because the mapping had been copied into the service, the benchmark's
 * baselines, and half a dozen diagnostic scripts -- and they had already drifted: two copies
 * read a column named `activation_count` that no migration ever wrote, so they silently
 * produced `NaN` in a field they then handed to the solver.
 *
 * A single mapping also gives the two clocks exactly one interpretation. `recorded_at` falls
 * back to `valid_from` for rows written before the transaction clock existed, which is the
 * only honest reconstruction available for them.
 */

import type { MemoryNode, SourceAuthority } from "./types.js";

export function nodeFromRow(row: Record<string, unknown>): MemoryNode {
  const validFrom = String(row.valid_from ?? "");
  const validTo =
    row.valid_to === null || row.valid_to === undefined || row.valid_to === ""
      ? null
      : String(row.valid_to);
  const recordedAt =
    row.recorded_at === null || row.recorded_at === undefined || row.recorded_at === ""
      ? validFrom
      : String(row.recorded_at);

  return {
    id: String(row.id),
    content: String(row.content ?? ""),
    valid_from: validFrom,
    valid_to: validTo,
    recorded_at: recordedAt,
    invalidated_at:
      row.invalidated_at === null || row.invalidated_at === undefined
        ? null
        : String(row.invalidated_at),
    source_authority: String(row.source_authority ?? "AI_INFERRED") as SourceAuthority,
    alpha: Number(row.alpha ?? 0.6),
    validation_count: Number(row.validation_count ?? 0),
    last_activated_at: String(row.last_activated_at ?? validFrom),
    is_guardrail: Number(row.is_guardrail ?? 0) === 1 || row.is_guardrail === true,
    session_id: String(row.session_id ?? ""),
    topic: String(row.topic ?? ""),
    created_commit: Number(row.created_commit ?? 0),
    // An empty value means the row predates typing, which `typeOf` reads as SEMANTIC. Keeping the empty string
    // rather than substituting a type here is what preserves that distinction.
    memory_type: String(row.memory_type ?? ""),
  };
}

/** Build a node for tests and diagnostics, filling the fields the case does not care about. */
export function makeNode(partial: Partial<MemoryNode> & { id: string }): MemoryNode {
  const validFrom = partial.valid_from ?? "2026-01-01T00:00:00.000Z";
  const merged: MemoryNode = {
    content: "",
    valid_from: validFrom,
    valid_to: null,
    recorded_at: validFrom,
    invalidated_at: null,
    source_authority: "AI_INFERRED",
    alpha: 0.6,
    validation_count: 0,
    last_activated_at: validFrom,
    is_guardrail: false,
    session_id: "",
    topic: "",
    created_commit: 0,
    memory_type: "",
    ...partial,
  };
  // A caller may legitimately pass `valid_to: undefined` through a Partial; normalise rather
  // than leaving an absent key where the domain type requires null.
  merged.valid_to = partial.valid_to ?? null;
  merged.recorded_at = partial.recorded_at ?? validFrom;
  return merged;
}
