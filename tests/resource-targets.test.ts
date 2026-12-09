/**
 * The three resource targets in the plan, and the two ways a memory number lies.
 *
 * BEFORE THIS FILE, NONE OF THE THREE HAD BEEN MEASURED. The plan lists:
 *
 *   idle lightweight service memory   <= 100 MB
 *   lightweight cold start            <= 2 s (excluding install and model download)
 *   低资源模式 / no discrete GPU        supported
 *
 * Measured with `scripts/measure-resources.ts`:
 *
 *   idle rss            74 MB   (70 MB of which is the bare Node runtime, so the engine's own share is 4 MB)  MET
 *   cold start, worst   122 ms  (tsx, TypeScript compiled on the fly -- an upper bound on the published package) MET
 *   loaded at 100k      602 MB rss / 385 MB heap, 3.94 KB per fact
 *
 * The third is not a target, it is a measured cost, and it is the one the engine should be judged on: there is no stated
 * budget for a loaded corpus, and 3.94 KB per fact is dominated by a per-fact term vector that the first query builds.
 *
 * Both files also record the two measurement errors that produced wrong numbers first:
 *
 *   - rss across sizes in one process: the plan's script reported 1,939 MB at 100k, which was the SUM of three peaks.
 *     Measured one size per process, 100k is 602 MB. The difference is 3x and it is not a code change.
 *   - a lazily built index: measuring "after bulkLoad" gives 9 MB at 100k and is true and useless, because the first
 *     query builds 302 MB of the 385.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const read = (name: string): string => readFileSync(join(ROOT, name), "utf8");

describe("resource targets", () => {
  it("records the idle memory figure and whether it meets the budget", () => {
    const text = read("DEVELOPMENT_STATUS.md");
    assert.ok(
      /74\s*MB/.test(text),
      "the idle footprint must be published: it is a target the plan states and it was never measured",
    );
    assert.ok(
      /空闲.*100\s*MB.*(✅|达标)|idle.*100\s*MB.*MET/i.test(text) || /空闲.*达标/.test(text),
      "the idle-memory verdict must be recorded, not just the number",
    );
  });

  it("records the cold start figure and that it is an upper bound", () => {
    const text = read("DEVELOPMENT_STATUS.md");
    assert.ok(/冷启动|cold start/i.test(text), "cold start is a stated target and must appear");
    assert.ok(
      /108|122|ms/.test(text),
      "the cold-start measurement must appear with its number",
    );
    assert.ok(
      /tsx|开发运行器|upper bound|上界/.test(text),
      "the cold-start number is measured on the TypeScript-on-the-fly runner, which is SLOWER than the published " +
        "package. Saying so is the difference between a figure and a claim.",
    );
  });

  it("states the loaded footprint, and does not present the cross-size rss as one size's cost", () => {
    // The defect: profile-scale.ts runs 10k, 50k and 100k in one process and prints rss per row. Node does not return
    // freed pages, so each row is the peak of everything before it. 1,939 MB was reported for 100k; measured alone it is
    // 602 MB.
    const profiler = read("scripts/profile-scale.ts");
    assert.ok(
      /does not return freed pages/.test(profiler),
      "the profiler must warn that its per-row rss accumulates across sizes, or a reader takes 1,939 MB as the loaded " +
        "footprint of a 100k corpus",
    );
    assert.ok(
      /measure-resources\.ts/.test(profiler),
      "the profiler must point at the script that measures one size per process",
    );
  });

  it("does not describe memory as unmeasured while claiming a verdict on it", () => {
    const status = read("DEVELOPMENT_STATUS.md");
    // A row that says "not measured" and marks the target met, or the reverse, is a contradiction a reader cannot resolve.
    const lines = status.split(/\r?\n/);
    for (const line of lines) {
      if (!/内存|memory/i.test(line)) continue;
      if (!/未测|not measured/i.test(line)) continue;
      assert.ok(
        !/✅/.test(line),
        `a line both says memory was not measured and marks it passed: ${line.trim().slice(0, 140)}`,
      );
    }
  });

  it("no published document contains a Unicode replacement character", () => {
    // MEASURED, and this one is about the tooling rather than the engine. Two rounds of Chinese prose were appended to
    // DEVELOPMENT_STATUS through a PowerShell `Add-Content` call that wrote the text via a non-UTF-8 code page: 1,260
    // replacement characters landed in lines 371-407 and the sections were unreadable until they were cut out and rewritten
    // through a Node writer with an explicit encoding.
    //
    // NOTHING CAUGHT IT. The documents still parsed, the tables still matched, and every assertion in this repository kept
    // passing -- because a corrupted sentence contains the same digits as the sentence it replaced. A replacement character
    // is the only trace that a file lost its encoding, so it is checked directly, across every document a reader is told to
    // read.
    const documents = [
      "README.md",
      "README.zh-CN.md",
      "ROADMAP.md",
      "DEVELOPMENT_STATUS.md",
      "BENCHMARK_RESULTS.md",
      "CHANGELOG.md",
      "docs/decisions/README.md",
    ];
    for (const name of documents) {
      const text = readFileSync(join(ROOT, name), "utf8");
      const count = (text.match(/\uFFFD/g) ?? []).length;
      if (count === 0) continue;
      const at = text.split(/\r?\n/).findIndex((line) => line.includes("\uFFFD"));
      assert.fail(
        `${name} contains ${count} Unicode replacement characters, first on line ${at + 1}. The file was written through ` +
          "a non-UTF-8 code page and its prose is unreadable; rewrite it with an explicit UTF-8 writer.",
      );
    }
  });
});
