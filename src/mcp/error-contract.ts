/** CortexDB's additive, versioned error metadata. This module has no storage or
 * transport dependencies; both the server and SDK use the same vocabulary.
 *
 * "rejected" describes this attempted operation, NOT an earlier operation
 * using the same key. No metadata means unknown, not proof of rejection.
 * Recovery is advisory; clients never automatically retry a mutation.
 */
import { projectMutation } from "./mutations.js";

const RECOVERY = {
  strict_replacement_conflict: "refresh_state",
  candidate_decision_conflict: "refresh_state",
  write_request_key_conflict: "inspect_request_key",
  invalid_write_request_id: "correct_input",
  request_queue_full: "bounded_backoff",
  database_busy: "bounded_backoff",
  rate_limited: "bounded_backoff",
} as const;

export type OperationErrorCode = keyof typeof RECOVERY;
export type OperationRecovery = (typeof RECOVERY)[OperationErrorCode] | "verify_outcome";
export type OperationOutcome = "rejected" | "unknown";
export type OperationErrorInfo = Readonly<{
  version: 1;
  code: OperationErrorCode;
  outcome: "rejected";
  recovery: Exclude<OperationRecovery, "verify_outcome">;
}>;

export function rejectionInfo(code: OperationErrorCode): OperationErrorInfo {
  return Object.freeze({ version: 1, code, outcome: "rejected", recovery: RECOVERY[code] });
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Decode only a known V1 code/recovery pair, never infer it from a message
 * string or a generic HTTP/JSON-RPC status. Unknown/future versions degrade
 * conservatively rather than becoming a spurious safe-to-retry receipt. */
export function readRejectionInfo(payload: unknown): OperationErrorInfo | undefined {
  if (!object(payload) || typeof payload.error !== "string" || !payload.error.trim() || !object(payload.error_info)) return undefined;
  const info = payload.error_info;
  if (info.version !== 1 || info.outcome !== "rejected" ||
      typeof info.code !== "string" || !Object.hasOwn(RECOVERY, info.code)) return undefined;
  const code = info.code as OperationErrorCode;
  return info.recovery === RECOVERY[code] ? rejectionInfo(code) : undefined;
}

/** Require the code to be applicable to the exact canonical SDK operation.
 * A server's different operation error must not become a rejection proof. */
export function rejectionMatchesTool(info: OperationErrorInfo, name: string, args: Record<string, unknown>): boolean {
  switch (info.code) {
    case "strict_replacement_conflict": return name === "memory_write" && args.strict_replaces === true;
    case "candidate_decision_conflict": return name === "memory_manage" && args.op === "candidate_review";
    case "write_request_key_conflict": return name === "memory_write" && typeof args.request_id === "string";
    case "invalid_write_request_id": return name === "memory_write" && args.request_id !== undefined;
    case "database_busy": return projectMutation(name, args) !== undefined;
    case "request_queue_full": return true;
    // REST's own rate limiter uses this code; MCP's HTTP limiter currently
    // rejects outside tools/call. Do not accept an unrelated tool result.
    case "rate_limited": return false;
  }
}

export function sameRejection(a: OperationErrorInfo | undefined, b: OperationErrorInfo | undefined): boolean {
  return a !== undefined && b !== undefined && a.code === b.code;
}

/** Common optional machine-error schema exposed by REST OpenAPI. Each known
 * code is paired with its actual recovery, rather than permitting a caller to
 * interpret an arbitrary code/action combination as safe. */
export function operationErrorInfoSchema(): Record<string, unknown> {
  return {
    type: "object", required: ["version", "code", "outcome", "recovery"],
    properties: { version: { const: 1 }, outcome: { const: "rejected" } },
    oneOf: Object.entries(RECOVERY).map(([code, recovery]) => ({
      properties: { code: { const: code }, recovery: { const: recovery } },
    })),
    additionalProperties: true,
  };
}
