/**
 * The Chinese, mixed-language and temporal benchmark suites, scored.
 *
 * WHY THIS FILE EXISTS SEPARATELY FROM run-benchmark.ts.
 *
 * `suites.ts` has defined these three suites for some time, and `tests/suites.test.ts` asserts facts about the DATA --
 * that every query names a fact that exists, that the negative query really is negative. Neither of those runs a
 * retriever. So the project had benchmark FIXTURES with no benchmark RESULT: nothing in the repository answered "what
 * does the engine actually score on the Chinese suite", which is exactly the kind of unmeasured claim the evaluation
 * plan exists to prevent.
 *
 * The main benchmark is a 6,820-fact synthetic corpus scored for Recall@k and NDCG. These suites are a different shape
 * and cannot be folded into it without distorting both:
 *
 *   - The Chinese and mixed suites are SMALL and assert on PRESENCE with a stated reason, including one honest negative
 *     where the correct answer is nothing. Recall@10 over ten facts would be noise.
 *   - The temporal suite asserts ANSWERS, not rankings: "what was true at instant T" has a right answer that either
 *     appears or does not, and a rule that leaked a superseded fact is a failure even if it ranked first.
 *
 * Each suite therefore reports a different measure, and each is reported separately rather than averaged into a single
 * number that would hide which capability failed.
 */
import { MemoryService } from "../storage/service.js";
import {
  MIXED_QUERIES,
  RETROACTIVE_FACT,
  RETROACTIVE_PROBES,
  TEMPORAL_FACTS,
  TEMPORAL_PROBES,
  ZH_FACTS,
  ZH_QUERIES,
} from "./suites.js";

export interface SuiteOutcome {
  /** One line the reader can check against the fixture. */
  case: string;
  passed: boolean;
  detail: string;
  /** The fixture's own justification, repeated so a failure explains itself. */
  because: string;
}

export interface SuiteReport {
  name: string;
  /** What the suite measures, in the terms the brief uses. */
  measures: string;
  passed: number;
  total: number;
  outcomes: SuiteOutcome[];
}

export interface SuiteBundle {
  reports: SuiteReport[];
  /** Facts loaded, so a reader can see the scale the numbers came from. */
  facts: number;
}

/**
 * A fixed clock for the temporal suite.
 *
 * The temporal fixtures name instants in 2026. Without a fixed `now`, `query()` and `asOf()` would be evaluated against
 * the wall clock, so a fixture asserting "this is what was true on 1 March" would depend on the day the benchmark ran.
 * Pinning it is the difference between a reproducible result and a date-sensitive one.
 */
const BENCH_NOW = Date.parse("2026-12-01T00:00:00.000Z");

function makeService(): MemoryService {
  // `now` belongs to the engine config, not to the service options: it is the clock the propagation and the validity
  // windows are evaluated against, not a service-level setting. Passing it here is what makes these suites reproducible
  // on any day in 2027.
  return new MemoryService({ dbPath: ":memory:", config: { now: BENCH_NOW } });
}

function row(id: string, content: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    content,
    source: "USER_STATED" as const,
    is_guardrail: false,
    session_id: "bench",
    topic: "ops",
    valid_from: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
}

/** The ids a query actually returned, in rank order. */
function rankedIds(service: MemoryService, text: string, topK: number): string[] {
  return service.query(text, { topK, now: BENCH_NOW }).ranked.map((entry) => entry.node.id);
}

/** The ids answerable at a valid instant, via the service's own `asOf`. */
function idsAsOf(service: MemoryService, validTime: string): string[] {
  return service.asOf({ validTime }).map((entry) => entry.node.id);
}

/**
 * Chinese and Chinese/English mixed retrieval.
 *
 * MEASURES: whether a character-level lexical path reaches the right fact when the question shares characters with it,
 * and whether it stays silent when it shares none. The second half is the part that matters: a retriever that always
 * returns its best guess looks good on the positive cases and is useless, because a caller cannot tell a real match from
 * a near-miss.
 */
export function runChineseSuites(): { zh: SuiteReport; mixed: SuiteReport; facts: number } {
  const service = makeService();
  service.bulkLoad([
    ...ZH_FACTS.map((fact) => row(fact.id, fact.content)),
    // The mixed suite asserts that BOTH languages' facts appear, so the English counterparts must exist. They are
    // taken from the same vocabulary as the Chinese ones, which is what makes "billing 超时" a fair test rather than a
    // coincidence.
    row("en_timeout", "the billing timeout is ninety seconds"),
    row("en_cache", "the cache is cleared on write"),
    row("en_deploy", "never deploy to production on a Friday"),
    row("en_replica", "the ledger service uses three replicas"),
  ]);

  const zhOutcomes = ZH_QUERIES.map((probe) => {
    const hits = rankedIds(service, probe.query, 5);
    if (probe.expect === "") {
      // The honest negative: the correct outcome is no confident answer. Measured behaviour is recorded rather than
      // assumed -- if the retriever does return something here, the case fails and the detail says what came back,
      // because a guess presented as a match is the failure mode this case exists to catch.
      const passed = hits.length === 0;
      return {
        case: probe.query,
        passed,
        detail: passed ? "returned nothing" : `returned ${hits.length}: ${hits.slice(0, 3).join(", ")}`,
        because: probe.because,
      };
    }
    const passed = hits.includes(probe.expect);
    return {
      case: probe.query,
      passed,
      detail: passed ? `found ${probe.expect}` : `expected ${probe.expect}, got ${hits.slice(0, 3).join(", ") || "nothing"}`,
      because: probe.because,
    };
  });

  const mixedOutcomes = MIXED_QUERIES.map((probe) => {
    const hits = rankedIds(service, probe.query, 10);
    const missing = probe.expect.filter((id) => !hits.includes(id));
    return {
      case: probe.query,
      passed: missing.length === 0,
      detail:
        missing.length === 0
          ? `found both: ${probe.expect.join(", ")}`
          : `missing ${missing.join(", ")}; got ${hits.slice(0, 4).join(", ") || "nothing"}`,
      because: probe.because,
    };
  });

  service.close();

  return {
    zh: {
      name: "CortexDB Chinese Bench",
      measures: "character-level lexical retrieval in Chinese, including one case where the correct answer is silence",
      passed: zhOutcomes.filter((outcome) => outcome.passed).length,
      total: zhOutcomes.length,
      outcomes: zhOutcomes,
    },
    mixed: {
      name: "CortexDB Mixed-language Bench",
      measures: "a bilingual query must reach both languages' facts; dropping one half is a wrong answer",
      passed: mixedOutcomes.filter((outcome) => outcome.passed).length,
      total: mixedOutcomes.length,
      outcomes: mixedOutcomes,
    },
    facts: ZH_FACTS.length + 4,
  };
}

/**
 * Temporal reasoning.
 *
 * MEASURES ANSWERS, NOT RANKINGS: for each probe, which facts must be answerable at an instant and which must not. A
 * superseded fact that leaks into an `as_of` answer is a failure even if it ranked first, because the point of the whole
 * two-clock design (ADR-0001) is that a stale answer is a wrong answer.
 *
 * NOTE ON `changed_between`: the fixture defines that probe kind, and the service has no single call that answers it. It
 * is DERIVED here -- the set of facts answerable at `to` minus the set answerable at `from` -- rather than skipped,
 * because "when did it change" is one of the four questions the plan names. Deriving it means the suite tests the
 * capability a caller actually needs, using the two primitives that exist, instead of testing an API that does not.
 */
export function runTemporalSuite(): { temporal: SuiteReport; facts: number } {
  const service = makeService();

  service.bulkLoad(
    TEMPORAL_FACTS.map((fact, index) => {
      const record = fact as unknown as {
        id: string;
        content: string;
        valid_from?: string;
        valid_to?: string;
        recorded_at?: string;
      };
      return row(record.id ?? `temporal_${index}`, record.content, {
        valid_from: record.valid_from ?? "2026-01-01T00:00:00.000Z",
        valid_to: record.valid_to,
        recorded_at: record.recorded_at,
      });
    }),
  );

  // A retroactive correction, which is the hardest case: the fact is asserted NOW about a period in the PAST.
  service.bulkLoad([
    row(RETROACTIVE_FACT.id, RETROACTIVE_FACT.content, {
      valid_from: RETROACTIVE_FACT.valid_from,
      recorded_at: RETROACTIVE_FACT.recorded_at,
    }),
  ]);

  const outcomes: SuiteOutcome[] = [];

  for (const probe of TEMPORAL_PROBES) {
    if (probe.kind === "as_of") {
      const answerable = idsAsOf(service, probe.at);
      const missing = probe.expect.filter((id) => !answerable.includes(id));
      const leaked = probe.forbid.filter((id) => answerable.includes(id));
      outcomes.push({
        case: `as_of ${probe.at}`,
        passed: missing.length === 0 && leaked.length === 0,
        detail:
          missing.length === 0 && leaked.length === 0
            ? `${probe.expect.length} answerable, ${probe.forbid.length} correctly absent`
            : `${missing.length ? `missing ${missing.join(", ")}; ` : ""}${leaked.length ? `LEAKED ${leaked.join(", ")}` : ""}`,
        because: probe.because,
      });
    } else {
      // Derived, not skipped: what became answerable between the two instants.
      const before = new Set(idsAsOf(service, probe.from));
      const after = idsAsOf(service, probe.to);
      const observed = after.filter((id) => !before.has(id));
      const missing = probe.expect.filter((id) => !observed.includes(id));
      const leaked = probe.forbid.filter((id) => observed.includes(id));
      outcomes.push({
        case: `changed_between ${probe.from} -> ${probe.to}`,
        passed: missing.length === 0 && leaked.length === 0,
        detail:
          missing.length === 0 && leaked.length === 0
            ? `${observed.length} fact(s) newly answerable, ${probe.forbid.length} correctly excluded`
            : `${missing.length ? `missing ${missing.join(", ")}; ` : ""}${leaked.length ? `LEAKED ${leaked.join(", ")}` : ""}`,
        because: probe.because,
      });
    }
  }

  // THE RETROACTIVE CASE, which is the one a single-clock system cannot pass (ADR-0001).
  //
  // The fixture's fact became TRUE in April 2025 but was only LEARNED in August 2025. The probe object therefore holds
  // two instants that are equal on one clock and different on the other:
  //
  //   validAt  = May 2025 -- it WAS true then, even though nothing knew it yet
  //   knownAt  = May 2025 -- it was NOT known then
  //   learnedBy= Sep 2025 -- by then it was both true and known
  //
  // The test is that the same instant (May) yields DIFFERENT answers depending on which clock is asked. With only valid
  // time the second question is unanswerable; with only transaction time the first is. Both must hold simultaneously.
  const retro = RETROACTIVE_PROBES as unknown as { validAt: string; knownAt: string; learnedBy: string };

  // (a) Valid clock: the fact IS answerable in May, because it was true then.
  {
    const answerable = idsAsOf(service, retro.validAt);
    const present = answerable.includes(RETROACTIVE_FACT.id);
    outcomes.push({
      case: `retroactive valid-time ${retro.validAt}`,
      passed: present,
      // The fixture's own note is the reason: truth does not wait for discovery.
      detail: present
        ? "the fact is answerable in May although it was not yet known"
        : "the fact is NOT answerable in May, which means valid time is being treated as transaction time",
      because: "a fact that became true in April was true in May regardless of when anyone learned it",
    });
  }

  // (b) Transaction clock: at the same instant, the fact is NOT yet known. This is the assertion that distinguishes a
  // genuine two-clock system from one with a single timestamp.
  {
    const known = service.asOf({ validTime: retro.knownAt, transactionTime: retro.knownAt }).map((entry) => entry.node.id);
    const present = known.includes(RETROACTIVE_FACT.id);
    outcomes.push({
      case: `retroactive transaction-time ${retro.knownAt}`,
      passed: !present,
      detail: present
        ? "the fact is reported as KNOWN in May, but it was only recorded in August: the two clocks have collapsed"
        : "correctly excluded: it was true in May but not yet recorded",
      because:
        "asking what the system believed in May must give a different answer from asking what was true in May",
    });
  }

  // (c) By September it is both true and known, so the fact must appear on both clocks.
  {
    const both = service.asOf({ validTime: retro.learnedBy, transactionTime: retro.learnedBy }).map((entry) => entry.node.id);
    const present = both.includes(RETROACTIVE_FACT.id);
    outcomes.push({
      case: `retroactive both-clocks ${retro.learnedBy}`,
      passed: present,
      detail: present ? "present on both clocks" : "absent, though it was both true and recorded by then",
      because: "a fact that was true and known must appear, or the clocks exclude too much",
    });
  }

  service.close();

  return {
    temporal: {
      name: "CortexDB Temporal Bench",
      measures:
        "point-in-time answers and change detection: a fact must not be answerable at an instant where it was already " +
        "false, and a retroactive correction must apply to the period it names",
      passed: outcomes.filter((outcome) => outcome.passed).length,
      total: outcomes.length,
      outcomes,
    },
    facts: TEMPORAL_FACTS.length + 1,
  };
}

export function runAllSuites(): SuiteBundle {
  const zh = runChineseSuites();
  const temporal = runTemporalSuite();
  return {
    reports: [zh.zh, zh.mixed, temporal.temporal],
    facts: zh.facts + temporal.facts,
  };
}

/** A stable, reviewable rendering. Failures are printed with their reason, never summarised away. */
export function renderSuites(bundle: SuiteBundle): string {
  const lines: string[] = [];
  for (const report of bundle.reports) {
    lines.push(`${report.name} — ${report.passed}/${report.total}`);
    lines.push(`  measures: ${report.measures}`);
    for (const outcome of report.outcomes) {
      lines.push(`  ${outcome.passed ? "PASS" : "FAIL"}  ${outcome.case}`);
      if (!outcome.passed) {
        lines.push(`        ${outcome.detail}`);
        lines.push(`        why this case exists: ${outcome.because}`);
      }
    }
    lines.push("");
  }
  lines.push(`facts loaded across these suites: ${bundle.facts}`);
  return lines.join("\n");
}
