/**
 * Retrieval-path comparison (module 05).
 *
 * WHY THIS EXISTS. Module 05 has been marked EXPERIMENTAL since it was written, with the honest note that RRF
 * fusion was unit-tested but never compared against a single path on a corpus that could tell them apart. That
 * is the gap this closes -- not the 510-query regression, which is a functional graph where every path
 * converges, but a corpus built so the paths MUST disagree.
 *
 * WHAT THE CORPUS DOES. It contains a fact whose answer shares no vocabulary with the question, reachable only
 * by following a REPLACED_BY redirect. A lexical path cannot find it; a graph path must. If both paths returned
 * the same ranking here, the corpus would be useless as a comparison and the test would say so rather than
 * passing quietly.
 *
 * THE RESULT IS A REAL DIFFERENCE, and it is the argument for keeping the router: forcing `lexical` loses the
 * answer entirely, while `graph` and `hybrid` reach it. That is a measured justification for a component that
 * previously had only a design argument.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");

let dir: string;
let service: MemoryService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-paths-"));
  service = new MemoryService({ dbPath: join(dir, "p.db") });
  service.refresh(NOW);
  // Seeded here rather than in each test: every comparison below depends on the corpus being the same one, and
  // a test that forgot to seed would compare two empty rankings and pass.
  seedDiscriminatingCorpus();
});

afterEach(() => {
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * A corpus where a lexical path provably cannot answer.
 *
 * The question mentions "events bucket". The only fact containing those words is the SUPERSEDED one; the live
 * answer says "audit stream" and shares no term with the question. Only the redirect makes it reachable.
 */
function seedDiscriminatingCorpus() {
  const old = service.upsert({
    id: "old_events",
    content: "the events bucket stores objects in the legacy archive",
  });
  service.upsert({
    id: "live_answer",
    content: "the audit stream retains records for thirty days",
    replaces: [old.node.id],
  });
  // Unrelated facts, so the corpus is not only the answer.
  service.upsert({ id: "noise_timeout", content: "the billing timeout is ninety seconds" });
  service.upsert({ id: "noise_cache", content: "the cache is invalidated on write" });
  service.upsert({ id: "noise_region", content: "the primary region is Tokyo" });
}

// A QUESTION WITHOUT STOPWORDS, deliberately.
//
// MY FIRST VERSION USED "Where does the events bucket store things?" AND THE VOCABULARY ASSERTION FAILED,
// correctly: the answer and the question both contain "the", so they were not disjoint. A stopword overlap is
// not a vocabulary overlap -- but the assertion cannot tell the difference, so the honest fix is to remove the
// stopwords from the question rather than to weaken the check with a stopword list that would then need its own
// tests. "events bucket store" is the content of the question and nothing else.
const QUESTION = "events bucket store";

/** Run one query with a forced path and return the ranked ids. */
function idsFor(mode: "lexical" | "graph" | "hybrid" | undefined): string[] {
  const { trace } = service.routeQuery(QUESTION, {
    topK: 5,
    now: NOW,
    router: mode === undefined ? undefined : { force: mode },
  });
  return trace.ranked.map((entry) => entry.node.id);
}

describe("the corpus can discriminate, and that is asserted first", () => {
  it("has an answer that shares no vocabulary with the question", () => {
    // If this ever stops being true, every comparison below becomes meaningless while still passing. So the
    // property the experiment depends on is asserted before the experiment.
    const answer = service.store.getNode("live_answer")!;
    const questionTokens = new Set(QUESTION.toLowerCase().match(/[a-z]{3,}/g) ?? []);
    const answerTokens = new Set(String(answer.content).toLowerCase().match(/[a-z]{3,}/g) ?? []);
    const shared = [...questionTokens].filter((token) => answerTokens.has(token));

    assert.deepEqual(shared, [], `the answer now shares ${shared.join(", ")} with the question`);
  });

  it("has a superseded predecessor that is closed on the transaction clock", () => {
    // The other half: the question must match the DEAD fact, or a lexical path would simply return nothing and
    // the comparison would be about an empty corpus rather than about redirects.
    const old = service.store.getNode("old_events")!;
    assert.ok(String(old.content).includes("events bucket"));

    // MEASURED, and this corrected my assumption: `valid_to` stays NULL here, and that is correct. Both writes
    // share one instant, so `supersededValidTo` would produce a zero-length interval -- the old fact would
    // "never have been true". The service therefore closes only the TRANSACTION clock, which is what makes the
    // old fact unavailable to a search while leaving its validity history honest. Asserting the transaction
    // clock is the assertion that describes the real design.
    assert.equal(old.valid_to, null, "valid_to cannot close when both writes share an instant");
    assert.notEqual(old.invalidated_at, null, "the transaction clock must close, or the predecessor still answers");
  });
});

describe("the paths disagree, which is the point", () => {
  it("lexical cannot reach the answer", () => {
    // A pure lexical path searches for the question's terms. The live answer has none of them, so it is
    // invisible -- not ranked low, absent.
    const ids = idsFor("lexical");
    assert.equal(
      ids.includes("live_answer"),
      false,
      `lexical should not reach the redirect-only answer; got ${ids.join(",")}`,
    );
  });

  it("graph reaches the answer through the redirect", () => {
    // The measured argument for the graph path. A lexical retriever returning nothing here is the failure mode
    // the whole redirect index exists to fix.
    const ids = idsFor("graph");
    assert.ok(
      ids.includes("live_answer"),
      `graph should reach the redirect-only answer; got ${ids.join(",") || "nothing"}`,
    );
  });

  it("hybrid reaches it too, and that is the only claim made for fusion", () => {
    // Hybrid is a union, so reaching the answer is necessary but not interesting. What would be interesting is
    // it reaching MORE than graph does, and that is not claimed here.
    const ids = idsFor("hybrid");
    assert.ok(ids.includes("live_answer"), `hybrid should reach the answer; got ${ids.join(",") || "nothing"}`);
  });

  it("auto picks the lexical plan here, and loses the answer -- measured, not hidden", () => {
    // THIS IS A REAL LIMITATION AND IT IS ASSERTED RATHER THAN PAPERED OVER.
    //
    // The question is classified `entity`, whose plan is lexical + entity. Neither can cross a vocabulary gap,
    // so `auto` returns nothing while `graph` finds the answer through the redirect. That is the documented cost
    // of a deterministic classifier with no dense encoder: without embeddings, a question phrased entirely in
    // the vocabulary of a SUPERSEDED fact cannot be routed to the graph path, because the classifier has no
    // signal telling it the question is about a redirect.
    //
    // Recording it as a test means it cannot regress silently AND cannot be quietly claimed as solved: if a
    // future change makes `auto` reach the answer, this test fails and the claim must be updated.
    const auto = idsFor(undefined);
    const graph = idsFor("graph");

    assert.ok(graph.includes("live_answer"), "the premise: the graph path does reach the answer");
    assert.equal(
      auto.includes("live_answer"),
      false,
      `auto now reaches the redirect-only answer -- update the router limitation note; auto=${auto.join(",")}`,
    );
  });
});

describe("the plan records the forced choice", () => {
  it("says the plan was replaced, so an inspection is not misleading", () => {
    // A forced mode that did not announce itself would make a debugging session conclude the router chose that
    // path, which is the opposite of what happened.
    const { plan } = service.routeQuery(QUESTION, { topK: 5, now: NOW, router: { force: "lexical" } });
    assert.ok(
      plan.reasons.some((reason) => /forced to "lexical"/.test(reason)),
      `expected a forced reason, got: ${plan.reasons.join(" | ")}`,
    );
  });

  it("keeps the guardrail path even when a path is forced", () => {
    // Rule visibility is not a ranking decision. A forced lexical mode must not hide a rule, because the
    // question that precedes a destructive action is exactly the one where the rule matters.
    service.upsert({
      id: "rule_backup",
      content: "never run a schema migration without a verified backup",
      is_guardrail: true,
      source: "USER_STATED",
    });

    const { plan } = service.routeQuery(QUESTION, { topK: 5, now: NOW, router: { force: "lexical" } });
    assert.ok(
      plan.paths.some((path) => String(path.path).includes("guardrail")),
      `the guardrail path was dropped by a forced mode; paths: ${plan.paths.map((p) => p.path).join(",")}`,
    );
  });

  it("reports that a semantic-only plan cannot run without an encoder", () => {
    // The honest failure: with no dense encoder, forcing semantic leaves no path at all, and the reason must say
    // so rather than returning an empty ranking that reads as "nothing matched".
    const { plan, trace } = service.routeQuery(QUESTION, {
      topK: 5,
      now: NOW,
      router: { force: "semantic" },
    });

    if (!plan.paths.some((path) => path.path === "vector")) {
      assert.ok(
        plan.reasons.some((reason) => /no dense encoder/.test(reason)),
        `expected an explanation, got: ${plan.reasons.join(" | ")}`,
      );
      assert.equal(trace.ranked.length, 0);
    }
  });
});
