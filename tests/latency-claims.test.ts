/**
 * Published performance figures must be reproducible, and the documents must not describe them as better than they are.
 *
 * THE DEFECT THIS EXISTS FOR, MEASURED THIS ROUND. DEVELOPMENT_STATUS published a scale table of 10k 1.77 ms / 50k 9.73 ms /
 * 100k 21.10 ms and concluded the 100k/20 ms target was "仅超 5%". Re-measured on this machine the same code costs 3.10 /
 * 18.30 / 37.07 ms -- consistently 1.7-1.9x slower, which is the signature of a different machine rather than a code change.
 * Checking out the commit that recorded the figure (73d5026) in a git worktree and measuring THAT commit's own code gave
 * 45.81 ms, which proved the current tree is not a regression and the published figure was simply taken elsewhere.
 *
 * The number was neither invented nor correct, which is the hardest kind of wrong to catch by reading. So this file checks
 * the properties that are mechanically decidable:
 *
 *   1. A missed target is stated as a MULTIPLE, not as "close". "仅超 5%" reads as nearly there; "超 1.85×" reads as work
 *      remaining. That wording is the difference between an honest report and a misleading one.
 *   2. The measured figures appear in the documents that discuss the targets, and the superseded figure is not left standing
 *      without the note explaining that it could not be reproduced.
 *   3. Every published curve names the command that produces it, so a reader can re-run it instead of trusting it.
 *
 * The measured values are duplicated here deliberately. A test that shelled out to the profiler would take a minute and
 * hundreds of megabytes per run, and would then only assert that a script agrees with itself. Pinning the numbers here means
 * a document edit that changes a figure fails until someone confirms the new value against a fresh run -- which is the
 * review step this defect needed and did not get.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const read = (name: string): string => readFileSync(join(ROOT, name), "utf8");

/** What `npx tsx scripts/profile-scale.ts` prints on this machine, as of the commit that added this file. */
const MEASURED: { size: string; value: string }[] = [
  { size: "10,000", value: "3.10" },
  { size: "50,000", value: "18.30" },
  { size: "100,000", value: "37.07" },
];

describe("published latency figures", () => {
  it("states the missed 100k target as a multiple, not as 'close'", () => {
    const status = read("DEVELOPMENT_STATUS.md");
    const roadmap = read("ROADMAP.md");

    // MEASURED: this assertion's first version simply rejected the phrase "仅超 5%" anywhere, and failed on the paragraph
    // that EXPLAINS the old claim was wrong -- a quotation of the defect, not a repetition of it. A check that cannot tell
    // a claim from a report of that claim forbids the honest sentence along with the dishonest one.
    //
    // The distinction is context: the phrase may appear inside the correction, and must not appear as a standalone
    // conclusion. So it is rejected only when it is near a target arrow or a check mark, which is how the documents state a
    // result, and accepted when the surrounding line records the correction.
    const corrective = /不可复现|并以实测值替换|superseded|unreproducible|规模曲线是错的|published curve was wrong/;
    const lines = status.split(/\r?\n/);
    for (const line of lines) {
      if (!/仅超\s*5%/.test(line)) continue;
      assert.ok(
        corrective.test(line),
        `a line claims the 100k target is "only 5% over" without being part of the correction: ${line.trim().slice(0, 120)}`,
      );
    }
    assert.ok(
      /1\.85/.test(status) || /1\.85/.test(roadmap),
      "the 100k miss must be stated as a multiple (1.85x), because that is what the measurement shows",
    );
  });

  it("publishes the measured figures rather than the unreproducible ones", () => {
    const status = read("DEVELOPMENT_STATUS.md");
    for (const { value } of MEASURED) {
      assert.ok(
        status.includes(value),
        `DEVELOPMENT_STATUS does not state the measured figure ${value} ms. Every size in the published curve must carry ` +
          "the number the script actually prints, or the curve is a claim without evidence.",
      );
    }
    // The three figures that could not be reproduced must not be presented as CURRENT. They may be quoted where the
    // correction explains them -- which is how a reader learns the figure changed -- so the check is per line and asks
    // whether the line is part of the correction.
    //
    // MEASURED: the first version rejected the bolded string anywhere, and failed on the very paragraph that records the
    // defect, because that paragraph quotes the old numbers. Same mistake as the "仅超 5%" assertion above, in the same
    // file: a check that cannot tell a claim from a report of that claim forbids the honest sentence too.
    const correctiveContext = /不可复现|unreproducible|73d5026|45\.81|曾发布|此前记录|规模曲线是错的|published curve was wrong/;
    for (const line of status.split(/\r?\n/)) {
      for (const stale of ["1.77 ms", "9.73 ms", "21.10 ms"]) {
        if (!line.includes(`**${stale}**`)) continue;
        assert.ok(
          correctiveContext.test(line),
          `${stale} is presented as a current figure on a line that is not part of the correction: ` +
            `${line.trim().slice(0, 140)}`,
        );
      }
    }
  });

  it("does not mention a superseded figure without saying it was superseded", () => {
    const status = read("DEVELOPMENT_STATUS.md");
    if (status.includes("21.10")) {
      assert.ok(
        /不可复现|unreproducible|73d5026|45\.81/.test(status),
        "the superseded 21.10 ms figure appears without the note explaining it was not reproducible, so a reader would take " +
          "it as current",
      );
    }
  });

  it("names the command that produced each published curve", () => {
    // A number without its command is a claim; a number with its command is evidence, because the reader can re-run it.
    const status = read("DEVELOPMENT_STATUS.md");
    assert.ok(
      /scripts\/profile-scale\.ts/.test(status),
      "the scale table must name the script that produced it, so a reader can reproduce it rather than trust it",
    );
  });

  it("does not describe memory as satisfied when it is not measured or not met", () => {
    // The stated budget is <=100 MB idle. What is actually measured is 1,939 MB resident with a 100k corpus in memory --
    // a different quantity, and an order of magnitude larger. Calling that "met" would be the same class of error as the
    // latency claim: a true measurement of something other than what the target names.
    const status = read("DEVELOPMENT_STATUS.md");
    if (/空闲.*100\s*MB.*✅/.test(status)) {
      assert.ok(
        /未测|not measured|1939|1,939/.test(status),
        "the idle-memory target is marked met without a note that the idle state was never measured and the loaded state " +
          "is far above the budget",
      );
    }
  });
});
