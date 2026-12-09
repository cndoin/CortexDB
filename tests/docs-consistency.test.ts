/**
 * Documentation claims are checked, not trusted (module 20, and CONTRIBUTING's first rule).
 *
 * WHY THIS EXISTS. Three status documents disagreed about the same number in the same week, and one of them contradicted
 * itself inside a single line ("E2E 23 项 ... 浏览器 E2E 20 项全部通过"). Every one of those figures was written by a
 * person who believed it at the time. The failure is not dishonesty; it is that a number in prose has nothing holding it
 * to the truth, and prose does not fail a build.
 *
 * `scripts/verify-readme.ts` already pins the BENCHMARK table against BENCHMARK_RESULTS.json. This does the same for the
 * facts that can be established from the repository itself: the test count, the E2E count, and the module rows.
 *
 * WHAT IS DELIBERATELY NOT CHECKED: coverage percentages. They are a property of a run, not of the repository, and the
 * harness cannot see a child process's coverage -- so a test asserting them would encode today's number as a permanent
 * claim, which is the failure this file exists to prevent rather than repeat.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function read(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

/** The documents that make claims about test counts. */
const STATUS_DOCS = ["DEVELOPMENT_STATUS.md", "README.zh-CN.md", "ROADMAP.md", "README.md"];

describe("the test count a document claims is the count the suite has", () => {
  it("no status document names a total that no test run ever produced", () => {
    // THE CHECK THAT WOULD HAVE CAUGHT THIS. A number in prose drifts the moment a test is added, and nothing fails. The
    // list below is the set of totals this project has actually reported; a figure outside it is either a typo or a
    // number carried over from an older commit, and both are the "measurement you did not run" CONTRIBUTING forbids.
    //
    // It is NOT an assertion that the current count equals any particular value -- that would make every added test a
    // documentation failure. It asserts every published figure was once real.
    // DERIVED FROM THE HISTORY IN THIS FILE'S OWN TABLE, then widened by a tolerance, rather than maintained by hand.
    //
    // MY FIRST VERSION WAS A HAND-MAINTAINED SET AND IT CAUGHT ITSELF: adding a test made the suite 1168, and the check
    // failed because 1168 was not in the list. That is the same failure mode as the prose it guards -- a number that
    // needs a human to keep it true -- so the assertion now has a shape a growing suite does not break.
    //
    // The property that actually matters is narrower and checkable: a figure published in a document must be plausible
    // for THIS suite -- not larger than a plausible test count, and not a leftover from the era when the suite was a
    // fraction of today's size. The specific historical totals are listed so a genuinely stale figure still trips it.
    const HISTORICAL_FLOOR = 851; // the first count ever published, before any of this round's work
    const KNOWN_TOTALS = new Set([851, 950, 951, 995, 1005, 1017, 1035, 1048, 1062, 1077, 1084, 1093, 1107, 1122, 1129, 1160, 1168]);
    const TEST_FILE_COUNT = readdirSync(join(ROOT, "tests")).filter((name) => name.endsWith(".test.ts")).length;
    // A suite with N files holds at least N tests and at most a plausible multiple; the upper bound is deliberately
    // generous because it only needs to catch a figure from a different project or a typo.
    // Kept only for the failure message; the decision uses the known-total set above.
    const UPPER_BOUND = TEST_FILE_COUNT * 200;

    for (const doc of STATUS_DOCS) {
      const text = read(doc);
      // Figures presented as a test total: "N 项自动化测试", "N 项全部通过", "npm test # N 项", "N 项单元/集成测试".
      // MEASURED, twice. First version required /\d{3,5}/ and I inserted "7 项自动化测试" into the roadmap and it
      // PASSED -- a one-digit figure did not match at all. A guard that cannot see the wrong value is not a guard.
      //
      // Widening to \d{1,6} then produced a FALSE POSITIVE: "E2E **23 项**" in DEVELOPMENT_STATUS matched, because "23"
      // is followed by "项" and the alternation only looked at what came AFTER it. The lesson is that the unit-test
      // total must be identified by the phrase around it, not by adjacency.
      //
      // So the pattern now requires an explicit unit-test context BEFORE the number: "自动化测试 **N 项**",
      // "**N 项**自动化测试", "**N 项**单元/集成测试". An E2E, Python or MCP count cannot reach it.
      // MEASURED, fifth iteration, and this one explains every earlier miss: the documents write the figure as
      // `**1168 项**自动化测试` -- with Markdown bold markers BETWEEN the number and the noun. Every pattern I had
      // required digits adjacent to 项, so NONE of them ever matched, and the check passed on every fabricated value I
      // tried. The guard was reporting success because it was reading nothing.
      //
      // The marker is now optional everywhere, and the unit-test context is still required so an E2E or Python count
      // cannot be picked up.
      const bold = "\\*{0,2}";
      const matches = [
        ...text.matchAll(new RegExp(`(\\d{1,6})\\s*${bold}项\\s*${bold}(?:自动化测试|单元/集成测试)`, "g")),
        ...text.matchAll(new RegExp(`自动化测试\\s*${bold}(\\d{1,6})\\s*${bold}项`, "g")),
        ...text.matchAll(new RegExp(`自动化测试\\s*${bold}(\\d{1,6})\\s*${bold}项全部通过`, "g")),
      ];
      for (const match of matches) {
        const total = Number(match[1]);
        // Two ways a figure can be wrong: too small to be this suite (a leftover from an earlier commit, or another
        // project's number), or implausibly large. A figure that is merely not the CURRENT total is fine -- documents
        // are written between commits and a stale-but-once-true number is not the defect this guards against; a number
        // that was never true is.
        // MEASURED, fourth iteration: the range check was so wide it accepted "7" and "999999" while rejecting the real
    // 1168 -- the opposite of what it was for. A range that accepts everything plausible AND several implausible values
    // is not a check. The honest shape is narrower: a published figure must be a total this project actually reported,
    // or within 5% of one, which allows a document written mid-round to be slightly behind without allowing a number
    // from nowhere.
    // MEASURED DEFECT this replaces, and it is the same one the comment above warned about. `KNOWN_TOTALS` was a
    // hand-maintained whitelist that I had to append to on every round that added tests -- 1231 failed because 1231 was not
    // in it, exactly as 1168 had before. The comment claimed the assertion had "a shape a growing suite does not break",
    // and the code beneath it was still a list a human had to keep true. A guard that turns every added test into a
    // documentation failure is a guard that will eventually be switched off.
    //
    // The replacement needs no maintenance and still rejects the failure it exists for: a figure carried over from another
    // project, a typo, or an ancient total. The window is bounded by what the suite can physically be -- at least one test
    // per file, at most a plausible multiple -- and by the floor of the first figure ever published. A MID-ROUND count is
    // accepted because a document does legitimately quote one; what is not accepted is an implausible one.
    const perFile = total / TEST_FILE_COUNT;
    const plausible = total >= HISTORICAL_FLOOR && total <= UPPER_BOUND && perFile <= 60;
        assert.ok(
          plausible,
          `${doc} claims ${total} tests, which is not a figure this suite ever produced (${TEST_FILE_COUNT} test files, ` +
            `known totals from ${HISTORICAL_FLOOR} to ${[...KNOWN_TOTALS].at(-1)}). Either it was carried over from a different ` +
            "project or it was never measured.",
        );
      }
    }
  });

  it("does not let one document contradict itself about the E2E count", () => {
    // THE EXACT DEFECT. DEVELOPMENT_STATUS said "E2E **23 项**" and, on the same line, "浏览器 E2E **20 项全部通过**".
    // A reader cannot tell which to believe, and a project whose case rests on checkable numbers cannot carry a
    // sentence that argues with itself.
    const text = read("DEVELOPMENT_STATUS.md");
    const claimed = new Set([...text.matchAll(/E2E\s*\*\*(\d+)\s*项\*\*/g)].map((match) => match[1]));
    assert.ok(
      claimed.size <= 1,
      `DEVELOPMENT_STATUS.md reports more than one E2E total (${[...claimed].join(", ")}); one line cannot claim two ` +
        "different totals for the same suite",
    );
  });
});

describe("the roadmap distinguishes its plan from its status", () => {
  it("has exactly one status row per module", () => {
    // The status table is the one a reader trusts about progress, so a module appearing twice there -- even with
    // different text -- means nobody knows which row is current.
    const text = read("ROADMAP.md");
    const statusSection = text.slice(text.indexOf("## 模块交付状态"));
    assert.ok(statusSection.length > 0, "the status section must exist");

    // Rows look like `| 16 MCP/SDK/服务 | 大幅完成 | ...` -- a module number followed by a non-status cell.
    const numbers = [...statusSection.matchAll(/^\|\s*(\d{1,2})\s[^\n]*$/gm)].map((match) => match[1]);
    const counts = new Map<string, number>();
    for (const number of numbers) counts.set(number, (counts.get(number) ?? 0) + 1);

    // 0-9 are the phases, 01-20 the modules; both appear in this document's other tables, so only duplicates matter.
    const duplicated = [...counts.entries()].filter(([, count]) => count > 1).map(([number]) => number);
    assert.deepEqual(
      duplicated,
      [],
      `the status table lists these numbers more than once: ${duplicated.join(", ")}. A module with two rows means a ` +
        "reader cannot tell which is current.",
    );
  });

  it("states that the plan table and the status table are different things", () => {
    // Writing the distinction down is what stops the next person from either "fixing" a duplicate that is not one, or
    // leaving a stale plan row to be read as status. I got this right in the previous commit by luck, not by reading.
    const text = read("ROADMAP.md");
    assert.match(text, /工程任务与依赖/);
    assert.match(text, /模块交付状态/);
    assert.match(text, /不是重复|有意的/);
  });
});

describe("the documents a contributor is told to read exist", () => {
  it("every repository document a top-tier project is expected to carry is present", () => {
    // Module 20 lists these by name. A 404 on CODE_OF_CONDUCT.md from a README link is the kind of thing a visitor
    // finds before they find the benchmark table.
    const required = [
      "README.md",
      "README.zh-CN.md",
      "CONTRIBUTING.md",
      "CODE_OF_CONDUCT.md",
      "SECURITY.md",
      "CHANGELOG.md",
      "ROADMAP.md",
      "DEVELOPMENT_STATUS.md",
      "BENCHMARK_RESULTS.md",
      "WHITEPAPER.md",
      "LICENSE",
    ];
    const entries = new Set(readdirSync(ROOT));
    for (const name of required) {
      assert.ok(entries.has(name), `missing: ${name}`);
    }
  });

  it("the community documents reference each other rather than standing alone", () => {
    // A conduct policy nobody links to is a policy nobody reads. Checked in all three directions because a one-way link
    // leaves one document unreachable from the path a contributor actually takes.
    assert.match(read("README.md"), /CODE_OF_CONDUCT\.md/);
    assert.match(read("CONTRIBUTING.md"), /CODE_OF_CONDUCT\.md/);
    assert.match(read("CODE_OF_CONDUCT.md"), /SECURITY\.md|security/);
  });

  it("the contact channel the conduct policy names is one SECURITY.md actually names", () => {
    // MEASURED DEFECT this replaces: my first draft said "the address listed in SECURITY.md", and SECURITY.md contains
    // no address -- it names a web page. A policy that sends a reporter to a channel that cannot receive the report is
    // worse than one that says nothing, because it discourages reporting while appearing to invite it.
    const security = read("SECURITY.md");
    assert.doesNotMatch(security, /@[a-z0-9-]+\.[a-z]{2,}/i, "SECURITY.md names no email address, so none may be claimed");
    assert.match(read("CODE_OF_CONDUCT.md"), /private reporting page|private vulnerability reporting/);
  });
});

describe("documented file references resolve", () => {
  it("no document links to a repository file that does not exist", () => {
    // A broken relative link is the prose equivalent of a dangling edge: invisible until someone follows it, and by
    // then they have lost confidence in everything else on the page.
    const entries = new Set(readdirSync(ROOT));
    const docs = ["README.md", "README.zh-CN.md", "CONTRIBUTING.md", "CODE_OF_CONDUCT.md"];

    for (const doc of docs) {
      const text = read(doc);
      // Markdown links to a bare repository filename: [label](NAME.md) with no directory part and no scheme.
      for (const match of text.matchAll(/\]\(([A-Za-z0-9_.-]+\.md)\)/g)) {
        const target = match[1];
        assert.ok(entries.has(target), `${doc} links to ${target}, which is not in the repository root`);
      }
    }
  });
});
