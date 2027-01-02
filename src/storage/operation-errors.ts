/** Domain conflict for an atomic strict correction. Its predecessor failed a
 * current/open precondition, not a storage integrity check. Client transports
 * can distinguish this state conflict without classifying arbitrary error text. */
export type StrictReplacementConflictReason =
  | "not found"
  | "already invalidated"
  | "archived"
  | "validity already bounded"
  | "not current";

export class StrictReplacementConflict extends Error {
  constructor(readonly predecessorId: string, readonly reason: StrictReplacementConflictReason) {
    super(`strict_replaces ${predecessorId}: predecessor ${reason}`);
    this.name = "StrictReplacementConflict";
  }
}

/** Candidate review has already reached the opposite final decision. A repeat
 * of the existing decision remains idempotent, but the opposite is a conflict. */
export class CandidateDecisionConflict extends Error {
  constructor() {
    super("Candidate already has a different decision.");
    this.name = "CandidateDecisionConflict";
  }
}

/** A durable write key is already committed to different sanitized input.
 * The new attempt was refused, but its previous operation may have succeeded.
 */
export class WriteRequestKeyConflict extends Error {
  constructor() {
    super("request_id already used with different input");
    this.name = "WriteRequestKeyConflict";
  }
}

export class InvalidWriteRequestId extends Error {
  constructor(message = "Invalid request_id") {
    super(message);
    this.name = "InvalidWriteRequestId";
  }
}

/** No schema migration ran. Only an initial open may retry this error. */
export class SchemaLockBusy extends Error {
  readonly statusCode = 503;
  constructor() {
    super("Project database initialization is busy");
    this.name = "SchemaLockBusy";
  }
}

/** BEGIN IMMEDIATE never acquired a write lock. The mutation did not run. */
export class WriteAdmissionTimeout extends Error {
  constructor() {
    super("Database writer is busy. This attempt did not run.");
    this.name = "WriteAdmissionTimeout";
  }
}
