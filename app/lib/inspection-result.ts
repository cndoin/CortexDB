/** Read-only Inspector results are untrusted until their visible contract is checked. */
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}
function textFields(value: unknown, fields: string[]): value is Record<string, unknown> {
  return record(value) && fields.every(field => typeof value[field] === "string");
}
function count(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function each(value: unknown, check: (entry: unknown) => boolean): boolean {
  return Array.isArray(value) && value.every(check);
}
function severity(value: unknown): boolean {
  return ["block", "warn", "info"].includes(String(value));
}
export function validRules(value: unknown): boolean {
  return each(value, rule => textFields(rule, ["id", "text"]) && severity(rule.severity) && typeof rule.enforceable === "boolean");
}
export function validVerification(value: unknown, action: string): boolean {
  return textFields(value, ["interpretation", "action"]) && value.action === action
    && ["PASS", "WARN", "BLOCKED", "REQUIRE_CONFIRMATION", "UNDECIDED"].includes(String(value.verdict))
    && typeof value.enforced === "boolean" && count(value.skippedScopedRules) && strings(value.notices)
    && each(value.violations, violation => textFields(violation, ["ruleId", "ruleText", "kind", "matched", "pattern", "explanation"]) && severity(violation.severity))
    && validRules(value.rules);
}
export function verifyDraftError(action: string, scope: Record<string, string>): string | undefined {
  if (!action.trim() || action.length > 8192) return "Enter an action of 1–8,192 characters.";
  if (Object.values(scope).some(value => value.trim() && !/^[\w.:-]{1,80}$/.test(value.trim())))
    return "Scope names must use letters, numbers, underscore, dot, colon or hyphen.";
}
export function comparisonBounds(before: string, after: string): URLSearchParams {
  const params = new URLSearchParams();
  const b = before ? new Date(before) : undefined;
  const a = after ? new Date(after) : undefined;
  if ((b && !Number.isFinite(b.getTime())) || (a && !Number.isFinite(a.getTime())))
    throw new Error("Choose valid local dates or leave the bounds empty.");
  if (b && a && b > a) throw new Error("Before must not be later than after.");
  if (b) params.set("before", b.toISOString());
  if (a) params.set("after", a.toISOString());
  return params;
}
function summary(value: unknown): boolean {
  return textFields(value, ["id", "content", "topic", "valid_from"]) && typeof value.is_guardrail === "boolean"
    && (value.valid_to === null || typeof value.valid_to === "string");
}
export function validComparison(value: unknown, bounds: URLSearchParams): boolean {
  if (!textFields(value, ["before", "after"]) || !record(value.counts)) return false;
  const before = Date.parse(String(value.before)), after = Date.parse(String(value.after));
  if (!Number.isFinite(before) || !Number.isFinite(after) || before > after) return false;
  if (bounds.has("before") && before !== Date.parse(bounds.get("before")!)) return false;
  if (bounds.has("after") && after !== Date.parse(bounds.get("after")!)) return false;
  return ["before", "after", "added", "removed", "changed", "unchanged"].every(key => count((value.counts as Record<string, unknown>)[key]))
    && each(value.added, summary) && each(value.removed, summary) && each(value.unchanged, summary)
    && each(value.changed, entry => textFields(entry, ["topic"]) && summary(entry.from) && summary(entry.to) && typeof entry.content_changed === "boolean")
    && ["added", "removed", "changed", "unchanged"].every(key => (value[key] as unknown[]).length === (value.counts as Record<string, unknown>)[key]);
}
function assertion(value: unknown): boolean {
  return textFields(value, ["nodeId", "attribute", "value", "authority"]) && typeof value.negated === "boolean";
}
export function validConflictReport(value: unknown): boolean {
  return record(value) && count(value.examined) && record(value.counts) &&
    ["critical", "warning", "info"].every(key => count((value.counts as Record<string, unknown>)[key]))
    && strings(value.unparsed) && each(value.undecided, entry => textFields(entry, ["left", "right", "reason"]) &&
      (entry.subject === null || typeof entry.subject === "string"))
    && each(value.conflicts, entry => textFields(entry, ["kind", "subject", "because", "overlap_start"]) &&
      ["critical", "warning", "info"].includes(String(entry.severity)) &&
      (entry.overlap_end === null || typeof entry.overlap_end === "string") &&
      assertion(entry.left) && assertion(entry.right) &&
      textFields(entry.suggestion, ["action", "rationale"]) && typeof entry.suggestion.confidence === "number"
      && Number.isFinite(entry.suggestion.confidence));
}
export function validDirectory(value: unknown): boolean {
  return record(value) && count(value.revision) && each(value.entities, entry =>
    textFields(entry, ["id"]) && strings(entry.aliases));
}
