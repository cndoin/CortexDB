/**
 * Guardrail patterns and their real limits (module 14).
 *
 * TWO CLAIMS ARE TESTED HERE, and both are the kind that a README can get wrong while the code is fine:
 *
 *   1. A PATTERN LIVES INSIDE THE RULE'S TEXT (`forbid: /.../`), not in a separate column. The README described
 *      `anti_pattern_regex` as a field for several rounds; there is no such column, `upsert` drops it silently, and
 *      the mechanism that actually works is inline. Documenting a field that does not exist is worse than
 *      documenting none, because a user follows it and their rule becomes advisory without a word of complaint.
 *
 *   2. `require:` IS FAR NARROWER THAN IT LOOKS. It means "this action MUST match X", so it fires on every action
 *      that does not -- including actions the rule was never about. That is asserted as the current behaviour
 *      rather than described as a bug, so a future change to make it conditional has to change this test and
 *      therefore notice the semantics moved.
 *
 * AND THE PROPERTY THAT MAKES THE WHOLE INTERLOCK WORTH HAVING: a rule reaches `memory_verify` whether or not
 * retrieval would have found it. Measured with 200 unrelated facts in the store.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import { HANDLERS } from "../src/mcp/handlers.js";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");

let dir: string;
let service: MemoryService;
let ctx: { service: MemoryService; now: number };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-guard-"));
  service = new MemoryService({ dbPath: join(dir, "g.db") });
  service.refresh(NOW);
  ctx = { service, now: NOW };
});

afterEach(() => {
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

interface VerifyResult {
  verdict: string;
  evaluated: boolean;
  fired: { id: string; kind: string; matched: string; pattern: string }[];
  summary: string;
  interpretation: string;
}

async function verify(action: string): Promise<VerifyResult> {
  return (await HANDLERS.memory_verify({ action }, ctx)) as unknown as VerifyResult;
}

/** A rule whose pattern is written inline, which is the only form that works. */
function writeRule(id: string, content: string): void {
  service.upsert({ id, content, is_guardrail: true, source: "USER_STATED" });
}

describe("a pattern is written inside the rule text", () => {
  it("blocks an action that matches its forbid pattern", async () => {
    writeRule("mem_drop", "Never drop a column without a backup. forbid: /ALTER\\s+TABLE[^;]*DROP\\s+COLUMN/");
    const result = await verify("psql -c 'ALTER TABLE users DROP COLUMN email'");
    assert.equal(result.verdict, "DENY");
    assert.equal(result.fired.length, 1);
    assert.equal(result.fired[0].kind, "anti-pattern");
  });

  it("allows an action that does not match", async () => {
    // The control. A pattern that fired on everything would pass the test above.
    writeRule("mem_drop", "Never drop a column without a backup. forbid: /ALTER\\s+TABLE[^;]*DROP\\s+COLUMN/");
    const result = await verify("reorder the imports in main.ts");
    assert.equal(result.verdict, "ALLOW");
    assert.deepEqual(result.fired, []);
  });

  it("reports UNDECIDED, not ALLOW, for a rule with no pattern", async () => {
    // THE DISTINCTION THE INTERLOCK DEPENDS ON. A prose rule cannot be evaluated mechanically, and treating that as
    // approval would mean the most carefully written rules -- the ones with no regex -- protect nothing.
    writeRule("mem_prose", "Be careful when touching the billing service.");
    const result = await verify("reorder the imports in main.ts");

    assert.equal(result.verdict, "UNDECIDED");
    assert.match(result.interpretation, /NOT approved/);
    assert.match(result.summary, /could not be evaluated mechanically/);
  });

  it("ignores a `anti_pattern_regex` property, because there is no such column", async () => {
    // MEASURED: the README described this field for several rounds. `upsert` accepts the object, drops the property,
    // and the rule stays advisory -- a silent failure that makes a rule look enforced when it is not. Asserting the
    // absence is what keeps the documentation honest.
    service.upsert({
      id: "mem_field",
      content: "Never drop a column without a backup.",
      is_guardrail: true,
      source: "USER_STATED",
      // Cast because the type correctly does not have this field.
      ...({ anti_pattern_regex: "ALTER\\s+TABLE[^;]*DROP\\s+COLUMN" } as Record<string, unknown>),
    } as never);

    assert.equal(
      (service.store.getNode("mem_field") as Record<string, unknown>).anti_pattern_regex,
      undefined,
      "the column does not exist, so the property cannot be stored",
    );
    const result = await verify("psql -c 'ALTER TABLE users DROP COLUMN email'");
    assert.equal(result.verdict, "UNDECIDED", "without an inline pattern the rule cannot block");
  });
});

describe("require: is narrower than it looks, and that is documented as behaviour", () => {
  it("fires on an action that has nothing to do with the rule", async () => {
    // THE LIMITATION, ASSERTED RATHER THAN DESCRIBED. There is no conditional form -- "if the action touches
    // package.json, then it must run npm install" -- so a `require:` rule demands its pattern of EVERY action in
    // scope, including ones it was never about.
    writeRule("mem_lock", "Always regenerate the lockfile. require: /npm\\s+(?:install|ci)/");
    const result = await verify("reorder the imports in main.ts");

    assert.equal(result.verdict, "DENY");
    assert.equal(result.fired[0].kind, "required-pattern");
    assert.equal(result.fired[0].matched, "", "a missing required pattern has no matched text");
  });

  it("passes when the action does contain the required pattern", async () => {
    // The control: a rule that denied everything would pass the test above.
    writeRule("mem_lock", "Always regenerate the lockfile. require: /npm\\s+(?:install|ci)/");
    const result = await verify("edit package.json then run npm install");
    assert.equal(result.verdict, "ALLOW");
  });
});

describe("a rule reaches the interlock whether or not retrieval found it", () => {
  it("fires with 200 unrelated facts competing for retrieval", async () => {
    // THE PROPERTY THAT MAKES THE INTERLOCK WORTH HAVING. `memory_verify` reads the guardrail set directly instead of
    // running a search first, so a rule with zero words in common with the action still blocks. If verification went
    // through retrieval, a rule that lost the ranking would silently stop protecting anything -- and the failure
    // would be a destructive action being allowed.
    writeRule("mem_migrate", "Never migrate production directly. forbid: /\\bmigrate\\b[^\\n]*--production/");
    for (let index = 0; index < 200; index++) {
      service.upsert({
        id: `mem_noise_${index}`,
        content: `the frontend component ${index} renders a table with pagination controls`,
        topic: "frontend",
      });
    }

    const result = await verify("npx prisma migrate deploy --production");
    assert.equal(result.verdict, "DENY");
    assert.equal(result.fired[0].id, "mem_migrate");
  });

  it("does not fire for a rule whose validity closed", async () => {
    // The other direction: an expired rule protects nothing, and returning it would deny actions the operator has
    // since withdrawn. Checked across both clocks, as the conflict module does.
    service.upsert({
      id: "mem_old_rule",
      content: "Never migrate production directly. forbid: /\\bmigrate\\b[^\\n]*--production/",
      is_guardrail: true,
      source: "USER_STATED",
      valid_from: "2024-01-01T00:00:00.000Z",
    });
    service.bulkInvalidate([{ id: "mem_old_rule", at: "2024-06-01T00:00:00.000Z" }]);

    const result = await verify("npx prisma migrate deploy --production");
    assert.equal(result.verdict, "ALLOW", "a withdrawn rule must not block");
  });
});

describe("severity is read from the prose", () => {
  it("treats a confirmation word as a confirmation rather than a prohibition", async () => {
    // The operator writes the severity when they write the sentence. A separate field would be a second thing to
    // keep in sync with the text, and the two would disagree.
    writeRule("mem_confirm", "Ask before rotating the production credentials. forbid: /rotate\\b[^\\n]*production/");
    const result = await verify("rotate the production credentials now");
    assert.equal(result.verdict, "REQUIRE_CONFIRMATION");
  });

  it("treats a bare prohibition as a block", async () => {
    writeRule("mem_never", "Never rotate the production credentials. forbid: /rotate\\b[^\\n]*production/");
    const result = await verify("rotate the production credentials now");
    assert.equal(result.verdict, "DENY");
  });
});
