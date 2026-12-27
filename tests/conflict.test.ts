/**
 * Fact and entity conflict governance tests (module 12).
 *
 * The regression this file exists for: the previous conflict check grouped by `topic` and reported every
 * overlapping pair. "the billing timeout is thirty seconds" and "the billing retry limit is three" share
 * the topic `billing` and were reported as conflicts. An operator shown that report learns to dismiss the
 * panel, and then dismisses the real contradiction with it.
 *
 * So the tests are mostly about NOT reporting: a same-topic pair with different attributes must be silent,
 * a compatible value written differently must be silent, and word-numbers must be undecided rather than
 * guessed in either direction.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  detectFactConflicts,
  extractAssertion,
  sameEntity,
  suggestResolution,
  valuesCompatible,
} from "../src/engine/conflict.js";
import { makeNode } from "../src/engine/node.js";
import { porterStem } from "../src/engine/text.js";

const NOW = Date.parse("2026-03-01T00:00:00Z");

function node(id: string, content: string, extra: Record<string, unknown> = {}) {
  return makeNode({
    id,
    content,
    topic: "billing",
    valid_from: "2026-01-01T00:00:00.000Z",
    recorded_at: "2026-01-01T00:00:00.000Z",
    ...extra,
  });
}

describe("assertion extraction", () => {
  it("splits a copula sentence into entity, attribute and value", () => {
    const assertion = extractAssertion(node("a", "the billing service timeout is 30 seconds"));
    assert.ok(assertion);
    assert.equal(assertion.attribute, "timeout");
    assert.match(assertion.subject, /timeout$/);
    assert.equal(assertion.numeric?.amount, 30);
    assert.equal(assertion.numeric?.unit, "duration");
  });

  it("does not parse a word-number, and does not pretend to", () => {
    // A word-number parser would need "one hundred and twenty", and getting it wrong silently is worse
    // than reporting the pair as undecided. The assertion still exists; it just has no numeric form.
    const assertion = extractAssertion(node("a", "the billing service timeout is thirty seconds"));
    assert.ok(assertion);
    assert.equal(assertion.numeric, undefined);
    assert.equal(assertion.value, "second thirty");
  });

  it("falls back to the node topic when the sentence names no entity", () => {
    // A memory stored under `topic = billing` with the text "the timeout is 90 seconds" IS an assertion
    // about the billing timeout: the writer supplied the subject. Refusing to parse it made a whole class
    // of rows invisible to the conflict check.
    const assertion = extractAssertion(node("a", "the timeout is 90 seconds"));
    assert.ok(assertion);
    assert.equal(assertion.attribute, "timeout");
    // The topic is stemmed along with everything else, so it appears as "bil". The point is that the subject\n    // is no longer just the attribute.\n    assert.ok(assertion.subject.split(" ").length >= 2, `expected an entity in the subject, got "${assertion.subject}"`);
  });

  it("still refuses a sentence with no entity and no topic", () => {
    assert.equal(extractAssertion(node("a", "the timeout is 90 seconds", { topic: "" })), null);
  });

  it("records negation as a signal", () => {
    const assertion = extractAssertion(node("a", "the cache is not enabled"));
    assert.ok(assertion);
    assert.equal(assertion.negated, true);
  });

  it("takes only the first sentence, so one paragraph does not attribute the wrong value", () => {
    const assertion = extractAssertion(node("a", "the billing timeout is 90 seconds. the retry limit is 3."));
    assert.ok(assertion);
    assert.equal(assertion.numeric?.amount, 90);
  });

  it("parses a config-style line", () => {
    const assertion = extractAssertion(node("a", "billing service timeout: 90 seconds"));
    assert.ok(assertion);
    assert.equal(assertion.attribute, "timeout");
    assert.equal(assertion.numeric?.amount, 90);
  });
});

describe("value comparison", () => {
  const a = (value: string, negated = false) => ({
    nodeId: "x", subject: "s", attribute: "a", value,
    numeric: undefined as never, negated, authority: "USER_STATED" as const, text: value,
  });

  it("treats the same measurement in different units as compatible", () => {
    const left = extractAssertion(node("a", "the billing timeout is 30 s"))!;
    const right = extractAssertion(node("b", "the billing timeout is 30000 ms"))!;
    const verdict = valuesCompatible(left, right);
    assert.equal(verdict.compatible, true);
    assert.match(verdict.reason, /same measurement in different units/);
  });

  it("treats different amounts of the same dimension as incompatible", () => {
    const left = extractAssertion(node("a", "the billing timeout is 30 seconds"))!;
    const right = extractAssertion(node("b", "the billing timeout is 90 seconds"))!;
    assert.equal(valuesCompatible(left, right).compatible, false);
  });

  it("does not report a contradiction between different dimensions", () => {
    // "30 seconds" and "30 MB" are two attributes that share a name, not a contradiction.
    const left = extractAssertion(node("a", "the billing limit is 30 seconds"))!;
    const right = extractAssertion(node("b", "the billing limit is 30 MB"))!;
    assert.equal(valuesCompatible(left, right).compatible, true);
  });

  it("reports opposite polarity on the same value as incompatible", () => {
    const left = extractAssertion(node("a", "the cache is enabled"))!;
    const right = extractAssertion(node("b", "the cache is not enabled"))!;
    const verdict = valuesCompatible(left, right);
    assert.equal(verdict.compatible, false);
    assert.match(verdict.reason, /opposite polarity/);
  });

  it("says nothing about different values with different polarity", () => {
    const left = extractAssertion(node("a", "the cache is enabled"))!;
    const right = extractAssertion(node("b", "the cache is not disabled"))!;
    assert.equal(valuesCompatible(left, right).compatible, true);
  });

  it("leaves a word-number undecided rather than guessing", () => {
    // Converting "thirty" would need a number-word parser handling "one hundred and twenty", and getting
    // that wrong silently is worse than reporting the pair as undecided.
    const left = extractAssertion(node("a", "the billing timeout is thirty seconds"))!;
    const right = extractAssertion(node("b", "the billing timeout is 90 seconds"))!;
    const verdict = valuesCompatible(left, right);
    // The word value has no numeric form, so the comparison declines to call it a contradiction.
    assert.equal(verdict.compatible, true);
    assert.match(verdict.reason, /no verdict/);
  });

  it("compares bare numbers with each other", () => {
    const left = extractAssertion(node("a", "the billing replicas is 3"))!;
    const right = extractAssertion(node("b", "the billing replicas is 5"))!;
    assert.equal(valuesCompatible(left, right).compatible, false);
  });

  void a;
});

describe("conflict detection", () => {
  it("does not report two facts that share a topic but not a subject", () => {
    // The exact regression this module exists for.
    const report = detectFactConflicts(
      [
        node("timeout", "the billing service timeout is thirty seconds"),
        node("retries", "the billing service retry limit is three"),
      ],
      NOW,
    );
    assert.deepEqual(report.conflicts, []);
  });

  it("reports two live assertions about the same subject with different values", () => {
    const report = detectFactConflicts(
      [
        node("a", "the billing service timeout is 30 seconds"),
        node("b", "the billing service timeout is 90 seconds"),
      ],
      NOW,
    );
    assert.equal(report.conflicts.length, 1);
    const conflict = report.conflicts[0];
    assert.equal(conflict.kind, "value");
    assert.equal(conflict.severity, "critical");
    assert.equal(conflict.subject, "bil servic timeout".replace("bil", porterStem("billing")));
  });

  it("names polarity as the kind when the values are the same and negated", () => {
    const report = detectFactConflicts(
      [
        node("a", "the cache flag is enabled"),
        node("b", "the cache flag is not enabled"),
      ],
      NOW,
    );
    assert.equal(report.conflicts.length, 1);
    assert.equal(report.conflicts[0].kind, "polarity");
  });

  it("classifies mismatched authority as an authority conflict", () => {
    const report = detectFactConflicts(
      [
        node("a", "the billing service timeout is 30 seconds", { source_authority: "USER_STATED" }),
        node("b", "the billing service timeout is 90 seconds", { source_authority: "AI_INFERRED" }),
      ],
      NOW,
    );
    assert.equal(report.conflicts[0].kind, "authority");
  });

  it("ignores an expired assertion: it contradicts nothing about the present", () => {
    const report = detectFactConflicts(
      [
        node("a", "the billing service timeout is 30 seconds", { valid_to: "2026-02-01T00:00:00.000Z" }),
        node("b", "the billing service timeout is 90 seconds"),
      ],
      NOW,
    );
    assert.deepEqual(report.conflicts, []);
  });

  it("ignores a pair whose validity never overlapped", () => {
    const report = detectFactConflicts(
      [
        node("a", "the billing service timeout is 30 seconds", {
          valid_from: "2026-01-01T00:00:00.000Z",
          valid_to: "2026-02-01T00:00:00.000Z",
        }),
        node("b", "the billing service timeout is 90 seconds", {
          valid_from: "2026-02-15T00:00:00.000Z",
        }),
      ],
      NOW,
    );
    assert.deepEqual(report.conflicts, []);
  });

  it("reports what it could not parse instead of dropping it", () => {
    const report = detectFactConflicts(
      [
        node("a", "something happened at some point yesterday"),
        node("b", "the billing service timeout is 30 seconds"),
      ],
      NOW,
    );
    assert.deepEqual(report.unparsed, ["a"]);
    assert.equal(report.examined, 2);
  });

  it("orders critical before warning before info", () => {
    const report = detectFactConflicts(
      [
        node("a", "the billing service timeout is 30 seconds"),
        node("b", "the billing service timeout is 90 seconds"),
        node("c", "the billing service timeout is 30 seconds"),
      ],
      NOW,
    );
    for (let i = 1; i < report.conflicts.length; i++) {
      const order = { critical: 0, warning: 1, info: 2 };
      assert.ok(order[report.conflicts[i - 1].severity] <= order[report.conflicts[i].severity]);
    }
    assert.ok(report.counts.critical >= 1);
  });

  it("lists a compatible overlap as undecided rather than as a conflict", () => {
    const report = detectFactConflicts(
      [
        node("a", "the billing service timeout is 30 s"),
        node("b", "the billing service timeout is 30000 ms"),
      ],
      NOW,
    );
    assert.deepEqual(report.conflicts, []);
    assert.equal(report.undecided.length, 1);
  });

  it("is deterministic across runs", () => {
    const nodes = [
      node("a", "the billing service timeout is 30 seconds"),
      node("b", "the billing service timeout is 90 seconds"),
      node("c", "the billing service timeout is 120 seconds"),
    ];
    assert.deepEqual(detectFactConflicts(nodes, NOW), detectFactConflicts(nodes, NOW));
  });
});

describe("resolution suggestions", () => {
  const left = extractAssertion(node("a", "the billing service timeout is 30 seconds", { source_authority: "USER_STATED" }))!;
  const right = extractAssertion(node("b", "the billing service timeout is 90 seconds", { source_authority: "AI_INFERRED" }))!;

  it("prefers the user-stated assertion and says why", () => {
    const suggestion = suggestResolution(left, right, node("a", "x"), node("b", "x"), true);
    assert.equal(suggestion.action, "keep-left");
    assert.equal(suggestion.keep, "a");
    assert.match(suggestion.rationale, /user-stated/);
  });

  it("asks the user when both assertions are user-stated", () => {
    // A disagreement between two user-stated facts is a disagreement in the source material, and picking
    // one would be inventing a fact.
    const both = { ...right, authority: "USER_STATED" as const };
    const suggestion = suggestResolution(left, both, node("a", "x"), node("b", "x"), true);
    assert.equal(suggestion.action, "ask-user");
    assert.ok(suggestion.confidence < 0.3);
  });

  it("never proposes deleting either side of a non-live pair", () => {
    const suggestion = suggestResolution(left, right, node("a", "x"), node("b", "x"), false);
    assert.equal(suggestion.action, "keep-both-annotated");
  });
});

describe("entity identity", () => {
  it("is same for identical names", () => {
    assert.equal(sameEntity("billing", "Billing").verdict, "same");
  });

  it("is same for a declared alias", () => {
    assert.equal(sameEntity("billing", "billingsvc", [{ from: "billing", to: "billingsvc" }]).verdict, "same");
  });

  it("is same for a type suffix", () => {
    assert.equal(sameEntity("billing", "billing-svc").verdict, "same");
  });

  it("is undecided for a region suffix, which may be a distinct instance", () => {
    const verdict = sameEntity("billing", "billing-eu");
    assert.equal(verdict.verdict, "undecided");
    assert.match(verdict.reason, /distinct instance/);
  });

  it("is undecided for an inflection difference, because a stemmer cannot tell a plural from a name", () => {
    const verdict = sameEntity("billing", "billings");
    assert.equal(verdict.verdict, "undecided");
    assert.match(verdict.reason, /inflection/);
  });

  it("is different for unrelated names", () => {
    assert.equal(sameEntity("billing", "ledger").verdict, "different");
  });
});

describe("configuration assertions across languages", () => {
  const compare = (left: string, right: string) => detectFactConflicts(
    [node("a", left), node("b", right)], NOW, { entities: [{ id: "gateway", aliases: ["网关"] }] });
  it("distinguishes version components from decimal measurements and preserves signed offsets", () => {
    assert.equal(compare("网关的版本号为 1.10。", "Gateway version is 1.1.").conflicts.length, 1);
    assert.equal(compare("网关版本是 1.10。", "Gateway version is 1.10.").conflicts.length, 0);
    assert.equal(compare("Gateway offset is -5 ms.", "Gateway offset is 5 ms.").conflicts.length, 1);
    assert.equal(compare("Gateway offset is -0.5 s.", "Gateway offset is -500 ms.").conflicts.length, 0);
  });
  it("reconciles duration units and detects Chinese polarity and changed status", () => {
    const same = compare("网关的超时时间为 1000 毫秒。下文无关。", "Gateway timeout is 1 second.");
    assert.equal(same.unparsed.length, 0);
    assert.equal(same.conflicts.length, 0);
    assert.equal(compare("网关超时：2秒", "Gateway timeout is 1 second.").conflicts.length, 1);
    assert.equal(compare("网关状态不是就绪。", "网关状态是就绪。").conflicts.length, 1);
    assert.equal(compare("网关状态是停止。", "网关状态是就绪。").conflicts.length, 1);
  });
});

describe("historical conflict recommendations respect the requested instant", () => {
  it("suggests the single live fact at reference time, even when both have now expired", () => {
    const left = node("historic-a", "billing timeout is 30 seconds", {valid_to: "2026-04-01T00:00:00.000Z"});
    const right = node("historic-b", "billing timeout is 90 seconds", {valid_to: "2026-02-01T00:00:00.000Z"});
    const report = detectFactConflicts([left, right], NOW, { includeClosed: true });
    assert.equal(report.conflicts.length, 1);
    assert.equal(report.conflicts[0].severity, "info");
    assert.equal(report.conflicts[0].suggestion.keep, "historic-a");
    const closed = detectFactConflicts([left, right], Date.parse("2026-05-01T00:00:00Z"), { includeClosed: true });
    assert.equal(closed.conflicts.length, 1);
    assert.equal(closed.conflicts[0].suggestion.keep, undefined);
    assert.match(closed.conflicts[0].suggestion.rationale, /neither assertion/);
  });
  it("does not arbitrarily prefer one equally timed inferred assertion", () => {
    const left = node("a", "billing timeout is 30 seconds", {source_authority:"AI_INFERRED"});
    const right = node("b", "billing timeout is 90 seconds", {source_authority:"AI_INFERRED"});
    for (const pair of [[left,right], [right,left]]) {
      const suggestion = detectFactConflicts(pair, NOW).conflicts[0].suggestion;
      assert.equal(suggestion.keep, undefined);
      assert.match(suggestion.rationale, /neither can be preferred/);
    }
  });
});
