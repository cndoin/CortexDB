// Shared by the audit log, writer admission and the client error decoder.
// This file must stay free of storage and transport dependencies.
const changes = new Set(["memory_write", "memory_link", "memory_feedback"]);
const maintenance = new Set([
  "entity_save", "archive", "rollback", "erase", "promote", "route_feedback", "candidate_submit", "candidate_review",
]);

export function isProjectMutation(value: unknown): value is string {
  return typeof value === "string" && (changes.has(value) || maintenance.has(value) || value === "write_constraint");
}

export function projectMutation(tool: string, input: Record<string, unknown>): string | undefined {
  if (changes.has(tool)) return tool === "memory_write" &&
    (input.is_guardrail || String(input.memory_type) === "CONSTRAINT") ? "write_constraint" : tool;
  if (tool === "memory_manage" && typeof input.op === "string" && maintenance.has(input.op)) return input.op;
  return undefined;
}
