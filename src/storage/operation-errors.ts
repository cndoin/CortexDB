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
