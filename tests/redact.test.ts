/**
 * Sensitive-data detection (module 14 and module 10).
 *
 * THE FALSE-POSITIVE TESTS MATTER AS MUCH AS THE TRUE-POSITIVE ONES, and they are written first in spirit: a detector
 * that flags everything is worse than none, because the operator learns to click past it. Every "must not fire" case
 * here is something that appears in this project's own memories -- a 16-digit order id, `process.env.TOKEN`, a
 * `<your password>` placeholder, prose that mentions the `sk-` prefix.
 *
 * THE SHAPE-ONLY PATTERNS ARE THE ONES THAT NEED VERIFICATION, and two of them have it: `password:` assignments are
 * checked for credential REFERENCES (a reference is not a secret), and card numbers are checked with a Luhn sum (16
 * digits is also the shape of a build number).
 *
 * MEASURED: 10/10 secrets detected, 0/10 prose false positives.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { findSensitive, redact, screenForStorage } from "../src/engine/redact.js";

/** Real-shaped credentials. Not real ones: every value here is either a documented example or invented. */
// `confidence` is carried per case rather than assumed, because two of these rules are MEDIUM on purpose: an
// assignment to a credential-named field and a 16-digit number both need extra verification (a reference check and a
// Luhn sum), and that extra step is exactly what makes them trustworthy. MEASURED: my first version of this table
// asserted `high` for all ten and two tests failed -- the engine was right and the test was wrong.
const SECRETS: { label: string; text: string; kind: string; confidence: "high" | "medium" }[] = [
  { label: "OpenAI-style key", text: "sk-proj-AbCdEf1234567890AbCdEf1234567890", kind: "api-key", confidence: "high" },
  { label: "AWS access key id", text: "AKIAIOSFODNN7EXAMPLE", kind: "aws-access-key", confidence: "high" },
  { label: "GitHub token", text: "ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789", kind: "api-key", confidence: "high" },
  { label: "Slack token", text: ["xoxb", "fixture".repeat(5)].join("-"), kind: "api-key", confidence: "high" },
  {
    label: "JWT",
    text: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    kind: "jwt",
    confidence: "high",
  },
  {
    label: "PEM private key",
    text: "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
    kind: "private-key",
    confidence: "high",
  },
  {
    label: "connection string",
    text: "postgres://admin:s3cr3t@db.internal:5432/prod",
    kind: "connection-string",
    confidence: "high",
  },
  { label: "password assignment", text: "password: hunter2isnotgood", kind: "password-assignment", confidence: "medium" },
  { label: "card number", text: "4111111111111111", kind: "credit-card", confidence: "medium" },
  { label: "bearer header", text: "Bearer abcdefghijklmnopqrstuvwxyz012345", kind: "bearer-token", confidence: "high" },
];

/** Text that must NOT be flagged. Each one is a shape this project actually stores. */
const PROSE: { label: string; text: string }[] = [
  { label: "ordinary fact", text: "the deploy pipeline requires a manual approval before production" },
  { label: "ordinary fact 2", text: "the cache ttl is five minutes and the region is Osaka" },
  { label: "a migration narrative", text: "we migrated from PostgreSQL to SQLite on 2026-06-01" },
  { label: "16-digit order id", text: "the order id is 1234567890123456" },
  { label: "16-digit build number", text: "the build number is 4567890123456789" },
  { label: "env-var reference", text: "set the token to process.env.GITHUB_TOKEN" },
  { label: "placeholder password", text: "enter your password: <your password>" },
  { label: "a prefix discussed in prose", text: "the sk- prefix denotes a Stripe key in our naming scheme" },
  { label: "a command", text: "run npm install then npm run build" },
  { label: "a number in prose", text: "the timeout is 300 seconds for the billing service" },
];

describe("every real credential shape is found", () => {
  for (const { label, text, kind, confidence } of SECRETS) {
    it(`finds a ${label}`, () => {
      const findings = findSensitive(text);
      assert.ok(findings.length > 0, `nothing found in ${label}`);
      assert.equal(findings[0].kind, kind);
      assert.equal(findings[0].confidence, confidence);
    });
  }
});

describe("ordinary prose is left alone", () => {
  for (const { label, text } of PROSE) {
    it(`does not flag ${label}`, () => {
      // The asymmetry is deliberate: a missed credential is one leak, but a detector that cries wolf on every fact is
      // one the operator turns off, which leaks everything.
      assert.deepEqual(findSensitive(text), [], `false positive on ${label}`);
    });
  }
});

describe("the two shape-only rules require verification", () => {
  it("rejects a credential REFERENCE, which is not a secret", () => {
    // `token = process.env.TOKEN` has the assignment shape and no secret. Flagging it would make every piece of
    // configuration advice unusable.
    for (const reference of [
      "token = process.env.TOKEN",
      "api_key: ${API_KEY}",
      "password: $DB_PASSWORD",
      "secret = <your secret>",
    ]) {
      assert.deepEqual(findSensitive(reference), [], `a reference must not be a finding: ${reference}`);
    }
  });

  it("accepts an assignment whose value is not a reference", () => {
    // The control: a rule that rejected everything with an `=` would pass the test above.
    const findings = findSensitive("api_key = hf_9f8e7d6c5b4a3210");
    assert.ok(findings.length > 0);
    assert.equal(findings[0].kind, "password-assignment");
  });

  it("validates card numbers with Luhn, so a 16-digit id is not a card", () => {
    // MEASURED: `1234567890123456` and `4567890123456789` both fail Luhn, which is why the prose test above passes.
    assert.deepEqual(findSensitive("the order id is 1234567890123456"), []);
    assert.equal(findSensitive("4111111111111111")[0]?.kind, "credit-card");
  });

  it("finds cards from more than one issuer prefix", () => {
    // A single-prefix rule would be a rule that only works for Visa.
    assert.equal(findSensitive("5500005555555559")[0]?.kind, "credit-card");
    assert.equal(findSensitive("378282246310005")[0]?.kind, "credit-card");
  });
});

describe("redaction preserves the fact and removes only the secret", () => {
  it("replaces the secret with a kind-labelled placeholder", () => {
    // A reader must be able to tell "something was removed here" from "this text was always like this", so the
    // placeholder names the kind rather than becoming an empty string or a generic asterisk run.
    const result = redact("deploy with sk-proj-AbCdEf1234567890AbCdEf1234567890 then verify");
    assert.equal(result.changed, true);
    assert.match(result.redacted, /deploy with \[redacted:api-key\] then verify/);
    assert.equal(result.redacted.includes("sk-proj"), false);
  });

  it("keeps the surrounding fact intact, which is the point", () => {
    const result = redact("the staging database password: hunter2isnotgood is rotated monthly");
    assert.match(result.redacted, /the staging database \[redacted:password-assignment\] is rotated monthly/);
  });

  it("redacts all occurrences, not just the first", () => {
    // Offsets are used rather than a substring replace, so two different occurrences of different secrets both go.
    const result = redact("AKIAIOSFODNN7EXAMPLE and ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789");
    assert.equal(result.findings.length, 2);
    assert.equal(/AKIA|ghp_/.test(result.redacted), false);
  });

  it("is idempotent on clean text", () => {
    const clean = "the deploy pipeline requires a manual approval";
    assert.equal(redact(clean).redacted, clean);
    assert.equal(redact(clean).changed, false);
  });
});

describe("does not double-report an overlapping fragment", () => {
  it("reports a PEM block once, not as a private key plus several sub-matches", () => {
    // The private-key pattern is declared first and claims its range, so later rules cannot re-report fragments
    // inside it. Without the claimed-range check the same text would appear several times in `findings`.
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----";
    const findings = findSensitive(pem);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].kind, "private-key");
  });

  it("does not let a stateful regex skip matches on a second call", () => {
    // A `g`-flagged RegExp keeps `lastIndex` between calls; reusing one would find nothing the second time. The module
    // builds a fresh regex per call, and this asserts it by calling twice.
    const text = "AKIAIOSFODNN7EXAMPLE";
    assert.equal(findSensitive(text).length, 1);
    assert.equal(findSensitive(text).length, 1, "the second call must behave like the first");
  });
});

describe("the storage policy keeps the fact and drops the secret", () => {
  it("stores a redacted version by default rather than refusing", () => {
    // THE DECISION THAT MAKES THIS USABLE. Refusing loses the fact along with the secret, and an agent that cannot
    // record "the staging database is at host X" because a password shared the sentence will stop recording at all.
    const decision = screenForStorage("the staging database password: hunter2isnotgood lives on host db-3");
    assert.equal(decision.refuse, false);
    assert.equal(decision.redacted, true);
    assert.match(decision.content, /db-3/, "the useful part of the fact must survive");
    assert.equal(/hunter2/.test(decision.content), false);
  });

  it("refuses only in strict mode, and only for a high-confidence finding", () => {
    // Strict is opt-in because a private key in a memory is worse than a missing fact, but silently dropping writes is
    // worse than both -- so the default is never to refuse.
    const strict = screenForStorage("AKIAIOSFODNN7EXAMPLE", { strict: true });
    assert.equal(strict.refuse, true);
    assert.match(strict.reason, /strict mode/);

    // A low-confidence finding does not trigger the refusal even in strict mode.
    const emailOnly = screenForStorage("contact ops@example.com", { strict: true });
    assert.equal(emailOnly.refuse, false);
    assert.equal(emailOnly.redacted, true);
  });

  it("passes clean text through untouched", () => {
    const decision = screenForStorage("the deploy pipeline requires a manual approval");
    assert.equal(decision.content, "the deploy pipeline requires a manual approval");
    assert.equal(decision.redacted, false);
    assert.equal(decision.refuse, false);
  });
});

describe("what this cannot do is stated, not implied", () => {
  it("misses a secret with no recognisable shape", () => {
    // ASSERTED SO THE LIMITATION CANNOT ROT INTO A FALSE CLAIM. "the password is hunter2" has no delimiter a pattern
    // can anchor on; a detector that claimed to catch it would be claiming natural-language understanding.
    // The README states this; this test keeps the statement honest.
    const shapeless = "the password is hunter2";
    const findings = findSensitive(shapeless);
    assert.deepEqual(
      findings,
      [],
      "a shapeless secret is not detected -- this is a known limit, and if a future change starts catching it, the " +
        "documentation must be revisited rather than quietly becoming understated",
    );
  });
});
