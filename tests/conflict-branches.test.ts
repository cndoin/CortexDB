/**
 * Conflict detection branches (module 12's fact-governance guarantees, module 20's coverage gate).
 *
 * WHY THESE BRANCHES. Module 12 asks to "distinguish a similar fact from a conflicting one", and the uncovered
 * branches in `conflict.ts` are exactly where that distinction is decided. Three of them carry the whole design:
 *
 *   POLARITY IS SETTLED FIRST. "the cache is enabled" and "the cache is not enabled" contradict. But "the cache is
 *   enabled" and "the queue is not enabled" are about different things and say nothing about each other -- reporting
 *   them as a conflict is the false positive that makes a conflict queue ignorable.
 *
 *   AN IDENTICAL VALUE IS "same value", not a conflict. An agent restating what it already knew is the most common
 *   thing an agent does; filing a conflict against itself would flood the queue.
 *
 *   A STEM MATCH IS UNDECIDED. `billing` and `billing-service` share a stem. Calling them the same entity merges two
 *   distinct systems' facts; calling them different misses a rename. UNDECIDED is honest, and it is NOT an approval.
 *
 * MEASURED: the public shape is `valuesCompatible(left: Assertion, right: Assertion)`, and an `Assertion` comes from
 * `extractAssertion(node)` -- not from a text pair. My first version of this file called `compareFacts("a", "b")`, a
 * function that does not exist. The tests below drive the real entry point with real nodes.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { extractAssertion, valuesCompatible, sameEntity } from "../src/engine/conflict.js";
import { makeNode } from "../src/engine/node.js";

/** Extract an assertion from a fact stated in a topic, failing loudly rather than returning undefined. */
function assertion(topic: string, content: string) {
  const extracted = extractAssertion(makeNode({ id: "mem_x", content, topic }));
  assert.ok(extracted !== undefined && extracted !== null, `no assertion extracted from: ${content}`);
  return extracted!;
}

describe("polarity is settled before the value", () => {
  it("treats the same value with opposite polarity as a contradiction", () => {
    // The core case module 12 exists for: a fact and its negation.
    const verdict = valuesCompatible(
      assertion("timeout", "the timeout is 300 seconds"),
      assertion("timeout", "the timeout is not 300 seconds"),
    );
    assert.equal(verdict.compatible, false);
    assert.match(verdict.reason, /opposite polarity/);
  });

  it("treats different values with different polarity as unrelated, not as a conflict", () => {
    // MEASURED branch. "X is 300" and "X is not 500" do not contradict: both can be true. Reporting them as a
    // conflict is the false positive that teaches a reviewer to approve without reading.
    const verdict = valuesCompatible(
      assertion("timeout", "the timeout is 300 seconds"),
      assertion("timeout", "the timeout is not 500 seconds"),
    );
    assert.equal(verdict.compatible, true);
    assert.match(verdict.reason, /say nothing about each other/);
  });

  it("reports an identical value as same, not as a conflict", () => {
    // MEASURED branch at line 393. An agent restating what it knew must not file a conflict against itself.
    const verdict = valuesCompatible(
      assertion("region", "the primary region is Osaka"),
      assertion("region", "the primary region is Osaka"),
    );
    assert.equal(verdict.compatible, true);
    assert.equal(verdict.reason, "same value");
  });
});

describe("numeric comparison beats string comparison", () => {
  it("compares quantities through their units", () => {
    // 1024 KB and 1 MB are one fact written twice. A string comparison would call them a contradiction, and a bare
    // number comparison would miss that 1 MB is not 1 KB.
    const verdict = valuesCompatible(
      assertion("cache", "the cache size is 1024 KB"),
      assertion("cache", "the cache size is 1 MB"),
    );
    assert.equal(verdict.compatible, true, "the same value in different units is not a contradiction");
  });

  it("detects a real numeric contradiction", () => {
    // The control: a comparator that called everything compatible would pass the test above and protect nothing.
    const verdict = valuesCompatible(
      assertion("timeout", "the timeout is 300 seconds"),
      assertion("timeout", "the timeout is 500 seconds"),
    );
    assert.equal(verdict.compatible, false);
  });

  it("does not equate quantities in different dimensions", () => {
    // 300 seconds vs 300 bytes: same number, different dimension, and a numeric comparison that ignored the unit would
    // call them equal.
    const verdict = valuesCompatible(
      assertion("size", "the size is 300 seconds"),
      assertion("size", "the size is 300 bytes"),
    );
    assert.notEqual(verdict.reason, "same value", "a shared number is not a shared value");
  });
});

describe("entity identity is undecided when only a stem matches", () => {
  it("treats a recognised type suffix as the same entity", () => {
    // MEASURED, and my first expectation was wrong: I assumed `billing` / `billing-service` would be undecided. It is
    // SAME, because there is a suffix rule -- `-service`, `-api`, `-db` -- that names a kind rather than a different
    // thing. This is a deliberate asymmetry: a known SUFFIX is evidence, a shared STEM is not.
    const verdict = sameEntity("billing", "billing-service");
    assert.equal(verdict.verdict, "same");
    assert.match(verdict.reason, /type suffix/i);
  });

  it("returns undecided for names that share only a stem", () => {
    // The stem case, which is genuinely undecided: `deploy` and `deployment` may be one thing or two, and nothing in
    // the strings settles it. UNDECIDED is not an approval, and a caller that reads it as one is making the mistake
    // the verdict exists to prevent.
    const verdict = sameEntity("deploy", "deployment");
    assert.equal(verdict.verdict, "undecided");
    assert.match(verdict.reason, /stem match is not evidence of identity/);
  });

  it("returns same for identical names", () => {
    assert.equal(sameEntity("billing", "billing").verdict, "same");
  });

  it("returns different for names with no shared structure", () => {
    // MEASURED branch at line 693: after normalisation and stemming, nothing is shared.
    assert.equal(sameEntity("billing", "zzzqqq").verdict, "different");
  });

  it("normalises presentation before deciding", () => {
    // `Billing_Service` and `billing-service` differ only in presentation, so a capital letter must not make two names
    // different entities.
    assert.notEqual(sameEntity("Billing_Service", "billing-service").verdict, "different");
  });

  it("never returns 'same' from a stem match alone", () => {
    // The property, asserted across pairs rather than one example: stem equality is the weakest signal and the code
    // routes it to undecided.
    // Stem-only pairs. A suffix pair is deliberately NOT in this list, because a recognised suffix IS evidence.
    for (const [left, right] of [
      ["deploy", "deployment"],
      ["cache", "caching"],
      ["migrate", "migration"],
      ["test", "testing"],
    ]) {
      assert.notEqual(
        sameEntity(left, right).verdict,
        "same",
        `${left}/${right} share a stem but must not be called identical`,
      );
    }
  });
});

describe("assertion extraction declines rather than guessing", () => {
  it("returns null for content with no extractable assertion", () => {
    // A paragraph may contain several assertions, and picking one out would attribute the wrong value to the subject.
    // Declining is what keeps the conflict report from inventing contradictions.
    const noise = makeNode({ id: "mem_n", content: "hmm, ok.", topic: "" });
    assert.equal(extractAssertion(noise), null);
  });

  it("returns null for empty content", () => {
    assert.equal(extractAssertion(makeNode({ id: "mem_e", content: "", topic: "x" })), null);
  });

  it("extracts from the FIRST sentence only", () => {
    // The single-sentence rule, and the reason: a second sentence may be about something else entirely.
    const node = makeNode({
      id: "mem_f",
      content: "the timeout is 300 seconds. also the cache ttl is five minutes.",
      topic: "timeout",
    });
    const extracted = extractAssertion(node);
    assert.ok(extracted !== undefined && extracted !== null);
    assert.match(String(extracted!.attribute), /timeout/i);
  });
});
