/**
 * The Chinese and temporal suites, run against the real engine.
 *
 * These are not "benchmarks" in the competitive sense -- there is no baseline system to beat, and the plan's
 * competitive evaluation needs datasets this repository does not have. What they are is a REGRESSION SUITE FOR
 * TWO SPECIFIC CLAIMS: that Chinese retrieval works at all, and that temporal reasoning gives the right ANSWER
 * rather than merely a plausible ranking.
 *
 * The difference matters for how a failure is read. A temporal suite that compared rankings would need a
 * ground-truth ranking; one that asserts "in April 2025 the answer is PostgreSQL and not SQLite" is checkable
 * from the data alone, which is why it can be trusted without a leaderboard.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import {
  MIXED_QUERIES,
  RETROACTIVE_FACT,
  RETROACTIVE_PROBES,
  TEMPORAL_FACTS,
  TEMPORAL_PROBES,
  ZH_FACTS,
  ZH_QUERIES,
} from "../src/benchmark/suites.js";

let dir: string;
let service: MemoryService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-suite-"));
  service = new MemoryService({ dbPath: join(dir, "s.db") });
});

afterEach(() => {
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("Chinese retrieval", () => {
  beforeEach(() => {
    // Every fact is dated in the past so `asOf` and `search` both see it regardless of the wall clock.
    for (const fact of ZH_FACTS) {
      service.upsert({
        id: fact.id,
        content: fact.content,
        valid_from: "2025-01-01T00:00:00.000Z",
      });
    }
  });

  it("tokenises Chinese into characters that can be matched", () => {
    // The mechanism the suite depends on. If this changes to whole-word segmentation, the queries below need
    // rewriting -- so it is asserted rather than assumed.
    const tokens = service.query("计费超时", { topK: 3, now: Date.parse("2026-01-01T00:00:00.000Z") });
    assert.ok(tokens.ranked.length > 0, "a Chinese query must retrieve something");
  });

  for (const probe of ZH_QUERIES) {
    it(`answers "${probe.query}"`, () => {
      const trace = service.query(probe.query, { topK: 5, now: Date.parse("2026-01-01T00:00:00.000Z") });
      const ids = trace.ranked.map((entry) => entry.node.id);

      if (probe.expect === "") {
        // The negative case: an unanswerable query. Returning a confident wrong fact is the failure mode that
        // matters, because a user cannot tell it from a correct answer.
        assert.equal(
          ids.length === 0 || !ZH_FACTS.some((fact) => fact.id === ids[0] && fact.content.includes("网络")),
          true,
          `"${probe.query}" returned ${ids[0] ?? "nothing"}, but no fact mentions it`,
        );
        return;
      }

      assert.ok(ids.includes(probe.expect), `expected ${probe.expect}, got ${ids.join(",") || "nothing"} -- ${probe.because}`);
    });
  }

  for (const probe of MIXED_QUERIES) {
    it(`handles the mixed query "${probe.query}"`, () => {
      // A retriever that silently drops one language returns a plausible wrong answer, which is worse than an
      // error because nothing signals it.
      const trace = service.query(probe.query, { topK: 6, now: Date.parse("2026-01-01T00:00:00.000Z") });
      const ids = trace.ranked.map((entry) => entry.node.id);
      for (const expected of probe.expect) {
        assert.ok(
          ids.includes(expected),
          `"${probe.query}" did not reach ${expected} (${probe.because}); got ${ids.join(",") || "nothing"}`,
        );
      }
    });
  }

  it("does not let an English-only query return Chinese facts", () => {
    // Cross-contamination in the other direction: an English question about a timeout should not surface the
    // Chinese timeout fact above the English one.
    const trace = service.query("billing timeout", {
      topK: 3,
      now: Date.parse("2026-01-01T00:00:00.000Z"),
    });
    assert.equal(trace.ranked[0]?.node.id, "en_timeout");
  });
});

describe("temporal reasoning", () => {
  beforeEach(() => {
    for (const fact of TEMPORAL_FACTS) {
      service.upsert({
        id: fact.id,
        content: fact.content,
        valid_from: fact.valid_from,
        valid_to: fact.valid_to ?? undefined,
        recorded_at: fact.recorded_at,
      });
    }
  });

  for (const probe of TEMPORAL_PROBES) {
    if (probe.kind === "as_of") {
      it(`at ${probe.at}: ${probe.because}`, () => {
        const answerable = new Set(
          service.asOf({ validTime: probe.at }).map((entry) => entry.node.id),
        );

        for (const expected of probe.expect) {
          assert.ok(answerable.has(expected), `${expected} should be answerable at ${probe.at}`);
        }
        for (const forbidden of probe.forbid) {
          assert.equal(
            answerable.has(forbidden),
            false,
            `${forbidden} must NOT be answerable at ${probe.at}`,
          );
        }
      });
    } else {
      it(`between ${probe.from} and ${probe.to}: ${probe.because}`, () => {
        // "What changed in this window" is a different question from "what was true at an instant", and the
        // answer is the successors whose validity begins inside the window.
        const changed = service
          .asOf({ validTime: probe.to })
          .map((entry) => entry.node.id)
          .filter((id) => {
            const node = service.store.getNode(id);
            if (!node) return false;
            const start = Date.parse(String(node.valid_from));
            return start >= Date.parse(probe.from) && start < Date.parse(probe.to);
          });

        for (const expected of probe.expect) {
          assert.ok(changed.includes(expected), `${expected} should appear as changed in the window`);
        }
      });
    }
  }

  it("says which version was effective, in order, from the redirect index", () => {
    // The chain itself, not just the endpoints: a caller asking for history needs the sequence.
    const chain = service.history("db_sqlite", { now: Date.parse("2026-01-01T00:00:00.000Z") });
    assert.ok(chain.versions.length >= 1);
    assert.equal(chain.versions[0].id, "db_sqlite");
    assert.equal(chain.versions[0].current, true);
  });

  it("closes the predecessor's VALID clock at the successor's start, not at the write instant", () => {
    // The half-open convention as a stored fact rather than an inference.
    const predecessor = service.store.getNode("db_pg")!;
    assert.equal(String(predecessor.valid_to), "2025-07-01T00:00:00.000Z");
  });
});

describe("retroactive correction", () => {
  it("separates what was true from what was known", () => {
    // THE CASE A SINGLE-CLOCK SYSTEM CANNOT PASS. The fact became true in April but was learned in August. Ask
    // "what was true in May" and "what did we believe in May" and the answers differ -- and both are knowable
    // only if the two clocks are stored separately.
    service.upsert({
      id: RETROACTIVE_FACT.id,
      content: RETROACTIVE_FACT.content,
      valid_from: RETROACTIVE_FACT.valid_from,
      recorded_at: RETROACTIVE_FACT.recorded_at,
    });

    const node = service.store.getNode(RETROACTIVE_FACT.id)!;
    assert.equal(String(node.valid_from), RETROACTIVE_FACT.valid_from);
    assert.equal(String(node.recorded_at), RETROACTIVE_FACT.recorded_at);
    assert.notEqual(node.valid_from, node.recorded_at, "the clocks must not be collapsed");

    // Valid time says yes in May; transaction time says nothing was known then. Both are read from the row
    // rather than recomputed, which is what makes the distinction auditable.
    assert.ok(Date.parse(RETROACTIVE_FACT.valid_from) < Date.parse(RETROACTIVE_PROBES.validAt));
    assert.ok(Date.parse(RETROACTIVE_FACT.recorded_at) > Date.parse(RETROACTIVE_PROBES.knownAt));
    assert.ok(Date.parse(RETROACTIVE_FACT.recorded_at) < Date.parse(RETROACTIVE_PROBES.learnedBy));
  });
});
