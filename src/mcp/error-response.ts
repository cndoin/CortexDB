/** Only explicitly proven rejected cases have machine-actionable metadata.
 * Never attach a rejection receipt to a generic internal or legacy validation
 * error: the latter may have been thrown after a mutation.
 */
import {
  CandidateDecisionConflict, InvalidWriteRequestId, StrictReplacementConflict, WriteRequestKeyConflict, WriteAdmissionTimeout,
} from "../storage/operation-errors.js";
import { WorkQueueFull } from "./work-queue.js";
import { rejectionInfo, type OperationErrorInfo } from "./error-contract.js";

export function knownRejection(error: unknown): { status: number; info: OperationErrorInfo } | undefined {
  if (error instanceof StrictReplacementConflict) return { status: 409, info: rejectionInfo("strict_replacement_conflict") };
  if (error instanceof CandidateDecisionConflict) return { status: 409, info: rejectionInfo("candidate_decision_conflict") };
  // Preserve the existing REST 400 response for conflicting write keys.
  if (error instanceof WriteRequestKeyConflict) return { status: 400, info: rejectionInfo("write_request_key_conflict") };
  if (error instanceof InvalidWriteRequestId) return { status: 400, info: rejectionInfo("invalid_write_request_id") };
  // Neither admission error can originate from the mutation or its commit.
  if (error instanceof WriteAdmissionTimeout) return { status: 503, info: rejectionInfo("database_busy") };
  if (error instanceof WorkQueueFull) return { status: 503, info: rejectionInfo("request_queue_full") };
  return undefined;
}
