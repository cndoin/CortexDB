/**
 * Sensitive-data detection (module 14's "sensitive data identification", module 10's "sensitive information filter").
 *
 * WHY THIS IS A SEPARATE MODULE FROM INJECTION DEFENCE. Injection is about WHO WROTE a memory -- is this text trying to
 * give instructions? Redaction is about WHAT IS IN it -- does this text contain a credential? A perfectly trustworthy
 * author can paste an API key, and an attacker writing injection text may leak nothing. Conflating them would mean
 * either missing pasted secrets or treating a leaked key as an attack.
 *
 * THE DESIGN CONSTRAINT THAT MAKES THIS USEFUL RATHER THAN ANNOYING: A DETECTOR THAT FLAGS EVERYTHING IS WORSE THAN
 * NONE, because the operator learns to ignore it. Every pattern here is anchored on a shape that does not occur in
 * ordinary prose, and the false-positive cases are tested as hard as the true positives. `sk-` alone is not a secret;
 * `sk-` followed by 32+ characters of the AWS/OpenAI alphabet usually is. A 40-character hex string is only a
 * credential when it is labelled as one or sits where a key belongs.
 *
 * WHAT THIS DOES NOT DO, and the README says so: it cannot recognise a secret that has no recognisable shape -- a
 * password written as "the password is hunter2", a private key pasted with its header stripped, a secret split across
 * two memories. Detection is a filter for the common cases, not a guarantee, and treating it as a guarantee is how a
 * store ends up with credentials in it while the dashboard reports zero findings.
 */

export type SensitivityKind =
  | "api-key"
  | "aws-access-key"
  | "private-key"
  | "jwt"
  | "bearer-token"
  | "password-assignment"
  | "connection-string"
  | "credit-card"
  | "email"
  | "phone";

export interface SensitivityFinding {
  kind: SensitivityKind;
  /** The literal text that matched. Present so a caller can confirm a finding, and redacted from reports. */
  match: string;
  /** Character offsets in the source, so a caller can redact precisely rather than by substring replace. */
  start: number;
  end: number;
  /** Why this pattern is a credential rather than ordinary text. Written for a human deciding whether to agree. */
  rationale: string;
  /** How much to trust the finding. `high` patterns have a shape nothing else has; `low` ones can appear in prose. */
  confidence: "high" | "medium" | "low";
}

export interface RedactionResult {
  /** The text with every finding replaced. */
  redacted: string;
  findings: SensitivityFinding[];
  /** True when at least one finding was replaced. */
  changed: boolean;
}

/** A pattern plus the reasoning a reviewer needs to judge it. */
interface Rule {
  kind: SensitivityKind;
  pattern: RegExp;
  rationale: string;
  confidence: "high" | "medium" | "low";
}

/**
 * ORDERED RULES. Order matters because a private-key block contains text that a narrower pattern could also match,
 * and because the first replacement must not destroy the context a later rule needs. Each pattern uses a global flag
 * so all occurrences are found, and none uses a lookbehind (unsupported in some runtimes and unnecessary here).
 */
const RULES: Rule[] = [
  {
    kind: "private-key",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
    rationale: "a PEM private-key block: the header alone is unambiguous, and nothing else uses this delimiters pair",
    confidence: "high",
  },
  {
    kind: "aws-access-key",
    pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
    rationale:
      "an AWS access key id: four fixed prefix letters followed by exactly 16 uppercase alphanumerics, a shape that " +
      "does not occur in prose or in ordinary identifiers",
    confidence: "high",
  },
  {
    kind: "api-key",
    pattern: /\b(?:sk|rk|pk|ghp|gho|ghu|ghs|ghr|xox[baprs])[-_][A-Za-z0-9_-]{20,}\b/g,
    rationale:
      "a provider-prefixed key (OpenAI/Stripe `sk-`, GitHub `ghp_`, Slack `xox`): the prefix selects the vendor and " +
      "the length is above anything a variable name would use",
    confidence: "high",
  },
  {
    kind: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    rationale: "three base64url segments with the `eyJ` JSON header: a JWT, and the three-part structure is distinctive",
    confidence: "high",
  },
  {
    kind: "bearer-token",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/gi,
    rationale: "an Authorization header value: the scheme keyword plus a long opaque token",
    confidence: "high",
  },
  {
    kind: "connection-string",
    pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|mssql):\/\/[^\s:@/]+:[^\s@/]+@/gi,
    rationale:
      "a URL with an inline password (`scheme://user:password@host`): the credentials sit in the authority section, " +
      "which is the part a connection string leaks",
    confidence: "high",
  },
  {
    kind: "password-assignment",
    pattern: /\b(?:password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*["']?([^\s"',;]{6,})["']?/gi,
    rationale:
      "an assignment to a credential-named field. MEDIUM rather than high because `password: <your password>` and " +
      "`token = process.env.TOKEN` both match -- a reference is not a secret, so the capture is checked below",
    confidence: "medium",
  },
  {
    kind: "credit-card",
    pattern: /\b(?:4[0-9]{12}(?:[0-9]{3})?|5[1-5][0-9]{14}|3[47][0-9]{13}|6(?:011|5[0-9]{2})[0-9]{12})\b/g,
    rationale:
      "a card number by issuer prefix and length. Checked with a Luhn sum below, because a 16-digit number that " +
      "fails Luhn is a build id or an order number, not a card",
    confidence: "medium",
  },
  {
    kind: "email",
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    rationale: "an email address. Low on its own -- it is a person's contact detail, not a credential -- but it is personal data and module 18 asks for it",
    confidence: "low",
  },
];

/** Values that look like credentials but are references to them. Matched against the captured value. */
const REFERENCE_VALUES = [
  /^process\.env\./i,
  /^os\.environ/i,
  /^\$\{?[A-Z_]+\}?$/, // ${TOKEN} or $TOKEN
  /^<[^>]+>$/, // <your token here>
  /^(?:your|my|the)[-_]/i,
  /^x{4,}$/i, // xxxx placeholder
  /^\*+$/,
  /^\.\.\.$/,
];

/**
 * Luhn checksum. A card number is the only pattern here where a wrong guess is likely, because 16 digits is also the
 * shape of order ids, build numbers and timestamps with no separators.
 */
function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index--) {
    let value = digits.charCodeAt(index) - 48;
    if (double) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    double = !double;
  }
  return sum > 0 && sum % 10 === 0;
}

/** True when a matched credential-shaped value is actually a reference or a placeholder. */
function isReference(value: string): boolean {
  return REFERENCE_VALUES.some((pattern) => pattern.test(value));
}

/**
 * Find every sensitive fragment in `text`.
 *
 * PURE AND SYNCHRONOUS. No entropy scoring, no ML, no I/O -- so it can run on every write without a latency budget,
 * and so a test can assert an exact finding list rather than a score.
 */
export function findSensitive(text: string): SensitivityFinding[] {
  const findings: SensitivityFinding[] = [];
  // Track occupied ranges so an overlapping later rule does not double-report a fragment already covered.
  const claimed: { start: number; end: number }[] = [];
  const overlaps = (start: number, end: number): boolean =>
    claimed.some((range) => start < range.end && end > range.start);

  for (const rule of RULES) {
    // A fresh regex per call: a `g`-flagged RegExp keeps `lastIndex` between calls, and reusing it would skip matches
    // on the second invocation. This is the classic stateful-regex bug and it is silent.
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      if (overlaps(start, end)) continue;

      // Rule-specific verification, because two of these patterns are shape-only and would otherwise cry wolf.
      if (rule.kind === "password-assignment") {
        const captured = match[1] ?? "";
        if (isReference(captured)) continue;
      }
      if (rule.kind === "credit-card") {
        const digits = match[0].replace(/\D/g, "");
        if (!luhnValid(digits)) continue;
      }

      claimed.push({ start, end });
      findings.push({
        kind: rule.kind,
        match: match[0],
        start,
        end,
        rationale: rule.rationale,
        confidence: rule.confidence,
      });
    }
  }

  // Sorted by position so a caller can redact by walking the list, and so the output is deterministic regardless of
  // the order the rules are declared in.
  return findings.sort((a, b) => a.start - b.start || a.end - b.end);
}

/** What a redacted fragment becomes. Keeps the KIND so a reader can tell a redaction from a deletion. */
function placeholder(finding: SensitivityFinding): string {
  return `[redacted:${finding.kind}]`;
}

/**
 * Replace every finding. The offsets are used rather than a global substring replace, because the same literal text
 * can legitimately appear twice and only one occurrence may be inside a credential.
 */
export function redact(text: string): RedactionResult {
  const findings = findSensitive(text);
  if (findings.length === 0) return { redacted: text, findings, changed: false };

  let out = "";
  let cursor = 0;
  for (const finding of findings) {
    out += text.slice(cursor, finding.start) + placeholder(finding);
    cursor = finding.end;
  }
  out += text.slice(cursor);
  return { redacted: out, findings, changed: true };
}

/**
 * Whether a memory may be STORED given its content.
 *
 * THE POLICY IS NOT "REFUSE". Refusing loses the fact along with the secret, and an agent that cannot record "the
 * staging database is at host X" because a password appeared in the same sentence will simply stop recording. The
 * default is to store the REDACTED form and report what was removed, so the fact survives and the secret does not.
 *
 * `high` confidence blocks only when the caller explicitly asks for strict mode, because a private key in a memory is
 * a worse outcome than a missing fact, but silently dropping writes is worse than both.
 */
export interface StoreDecision {
  /** The content to store -- redacted when anything was found. */
  content: string;
  findings: SensitivityFinding[];
  /** True when the caller should be told something was removed. */
  redacted: boolean;
  /** True when storage must be refused entirely. Only in strict mode with a high-confidence finding. */
  refuse: boolean;
  reason: string;
}

export function screenForStorage(text: string, options: { strict?: boolean } = {}): StoreDecision {
  const { findings } = redact(text);
  if (findings.length === 0) {
    return { content: text, findings, redacted: false, refuse: false, reason: "no sensitive fragment found" };
  }

  const high = findings.filter((finding) => finding.confidence === "high");
  const kinds = [...new Set(findings.map((finding) => finding.kind))].join(", ");

  if (options.strict === true && high.length > 0) {
    return {
      content: text,
      findings,
      redacted: false,
      refuse: true,
      reason: `strict mode: refused to store ${high.length} high-confidence credential(s) (${kinds})`,
    };
  }

  return {
    content: redact(text).redacted,
    findings,
    redacted: true,
    refuse: false,
    reason: `stored with ${findings.length} fragment(s) redacted (${kinds}); the fact is kept, the secret is not`,
  };
}
