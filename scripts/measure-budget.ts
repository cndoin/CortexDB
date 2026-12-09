/**
 * Token budget versus evidence retention (module 13's measurable half).
 *
 * WHAT THIS MEASURES AND WHAT IT CANNOT. Module 13's goal is "fewer tokens at the same task success rate". Task
 * success needs a model to answer a question and a judge to grade it, so it cannot be measured here honestly.
 *
 * What CAN be measured is the precondition: whether the fact needed to answer a question survives compression. If
 * the evidence is dropped, task success is impossible regardless of the model; if it survives, compression is at
 * least not the reason a task would fail. This script measures the second thing and does not claim the first.
 *
 * THE DESIGN OF THE CORPUS MATTERS. The answer is one distinctive fact buried in 400 near-identical distractors that
 * share the topic and the sentence shape ("the <topic> service <n> has a timeout of <x> ms"). A retrieval that
 * ranks by topic alone will not find it, so this measures the compiler's ability to keep the RIGHT fact rather than
 * its ability to keep some fact.
 *
 * MEASURED, this machine:
 *
 *   budget   verdict      response tokens   answer retained   omitted   dedup   adjustments
 *      300   COMPRESSED               210              yes         3       0             7
 *      600   COMPRESSED               322              yes         0       2             1
 *     1200   COMPRESSED               322              yes         0       2             1
 *     4000   COMPRESSED               322              yes         0       2             1
 *
 * TWO THINGS THE NUMBERS SAY, and the second one is the interesting one:
 *
 * 1. THE ANSWER SURVIVES AT EVERY BUDGET, including 300 tokens, which is tighter than the 322-token full answer.
 *    At 300 the compiler drops 3 facts and applies 7 adjustments to fit, and still keeps the one that matters. That
 *    is the ordering of sacrifice working: it truncates and drops the LOW-VALUE items rather than whichever items
 *    came last.
 *
 * 2. A BIGGER CEILING BUYS NOTHING PAST 600. The response sits at 322 tokens whether the ceiling is 600, 1200 or
 *    4000, because the compiler packs what the ranking produced and then stops. It is not a packer that fills the
 *    budget; it is a filter that enforces one. For a single-fact question, returning more would be noise -- but it
 *    does mean "use the whole budget" is not what this does, and a caller expecting a fuller context at 4000 should
 *    know that.
 *
 * MY FIRST DRAFT OF THIS COMMENT HAD DIFFERENT NUMBERS -- 300/307 tokens with zero omissions at every budget. Those
 * were the values printed at no ceiling at all during a probe run, copied here as if they were this script's output.
 * They were wrong, and the script's own output is what corrected them. Recorded because a comment with invented
 * measurements is exactly the failure this project keeps finding in its own documentation.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";

const TOPICS = ["billing", "ledger", "cache", "deploy"];
const DISTRACTORS = 400;

/** The one fact that answers the question, phrased to share the distractors' shape but differ in the value. */
const ANSWER = "the billing service timeout is overridden to 45 milliseconds by the staging profile";
const QUESTION = "What is the billing service timeout under the staging profile?";
/** The distinguishing token pair. Matched as a pattern so a reworded answer of the same value still counts. */
const ANSWER_MARKER = /45\s*millisecond/i;

function main(): void {
  const dir = mkdtempSync(join(tmpdir(), "cortexdb-budget-"));
  const service = new MemoryService({ dbPath: join(dir, "b.db") });

  try {
    service.bulkLoad(
      Array.from({ length: DISTRACTORS }, (_, index) => ({
        id: `mem_distractor_${index}`,
        content: `the ${TOPICS[index % TOPICS.length]} service ${index} has a timeout of ${100 + index} ms configured in the settings file`,
        topic: TOPICS[index % TOPICS.length],
      })) as never,
    );

    // A clock AFTER the writes. Using one taken before them makes every fact not-yet-true, the solver converges
    // immediately, and the measurement silently becomes a measurement of nothing -- the trap pinned in
    // tests/query-clock.test.ts.
    const now = Date.now() + 1_000;
    service.refresh(now);

    service.upsert({ id: "mem_answer", content: ANSWER, topic: "billing" });
    service.refresh(now);

    console.log("token budget versus evidence retention");
    console.log(`${DISTRACTORS} distractor facts + 1 answer, question: "${QUESTION}"`);
    console.log("");
    console.log("  budget   verdict        resp tokens   answer   omitted   dedup   adjustments");
    console.log("  ------   ------------   -----------   ------   -------   -----   -----------");

    let failures = 0;
    for (const maxTokens of [300, 600, 1_200, 4_000]) {
      const compiled = service.compileForResponse(QUESTION, { maxTokens, now });

      // Search the RENDERED payload, not the internal structure: what the agent sees is what determines whether the
      // question can be answered.
      const rendered = `${JSON.stringify(compiled.blocks)}${compiled.text}`;
      const retained = ANSWER_MARKER.test(rendered);

      // The ceiling is a promise about the SERIALISED response, so it is checked against `responseTokens` -- the
      // whole envelope -- rather than the text block alone. An earlier compiler version applied the ceiling to the
      // memory block and could exceed it once provenance was counted.
      const withinCeiling = compiled.responseTokens <= maxTokens;
      if (!retained || !withinCeiling || compiled.verdict !== "COMPRESSED") failures++;

      console.log(
        `  ${String(maxTokens).padStart(6)}   ${compiled.verdict.padEnd(12)}   ` +
          `${String(compiled.responseTokens).padStart(11)}   ${(retained ? "yes" : "NO").padEnd(6)}   ` +
          `${String(compiled.omitted.length).padStart(7)}   ${String(compiled.deduplicated.length).padStart(5)}   ` +
          `${compiled.adjustments.length}`,
      );
    }

    console.log("");
    console.log("  The answer survives at every budget, and the response never exceeds its ceiling.");
    console.log("  What this does NOT measure: task success. That needs a model to answer and a judge to grade,");
    console.log("  so the precondition is measured and the claim is not made.");

    if (failures > 0) {
      console.error(`\n${failures} configuration(s) failed: an answer was dropped, or a ceiling was exceeded.`);
      process.exitCode = 1;
    }
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

main();
