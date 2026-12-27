import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadLoCoMo, runLoCoMo } from "../src/benchmark/locomo.js";
import { runLongMemEval } from "../src/benchmark/longmemeval.js";

async function dataset<T>(rows: unknown[], fn: (file: string) => T | Promise<T>) {
  const dir = mkdtempSync(join(tmpdir(), "benchmark-adapters-"));
  try {
    const file = join(dir, "synthetic.json");
    writeFileSync(file, JSON.stringify(rows));
    return await fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const locomo = () => ({
  sample_id: "synthetic-one",
  conversation: {
    session_1_date_time: "10:00 am on 1 January, 2026",
    session_1: [
      { dia_id: "D1:1", text: "The parcel is turquoise.", speaker: "Rin" },
      { dia_id: "D1:2", text: "The bicycle has a bell.", speaker: "Noah" },
    ],
  },
  qa: [{ question: "What colour is the parcel?", category: 1, evidence: ["D1:1"] }],
});

const lme = () => ({
  question_id: "synthetic-future",
  question_type: "information",
  question: "What colour is the parcel?",
  question_date: "2026-01-01T12:00:00Z",
  haystack_session_ids: ["earlier", "later"],
  haystack_dates: ["2026-01-01T09:00:00Z", "2026-01-02T09:00:00Z"],
  haystack_sessions: [
    [{ role: "user", content: "I am collecting a parcel tomorrow." }],
    [{ role: "user", content: "The parcel is turquoise." }],
  ],
  answer_session_ids: ["later"],
});

describe("synthetic evidence benchmark adapters", () => {
  it("rejects duplicate LoCoMo sample IDs before grading or vector indexing", async () => {
    await assert.rejects(dataset([locomo(), locomo()], loadLoCoMo), /Duplicate LoCoMo sample ID/);
  });

  it("rejects a labelled LoCoMo question whose referenced turn does not exist", async () => {
    const sample = locomo();
    sample.qa[0].evidence = ["D99:1"];
    await assert.rejects(dataset([sample], (file) => runLoCoMo({ file, topK: 2 })), /Unknown evidence turn/);
  });

  it("keeps valid turn evidence and explicitly unlabelled questions distinct", async () => {
    const sample = locomo();
    sample.qa.push({ question: "How old is Rin?", category: 1, evidence: [] });
    sample.qa.push({ question: "Does Noah own a television?", category: 5, evidence: [] });
    const report = await dataset([sample], (file) => runLoCoMo({ file, topK: 2 }));
    assert.equal(report.questions_evaluated, 3);
    assert.equal(report.summary.bm25.labelled_queries, 1);
    assert.equal(report.summary.bm25.answerable_queries, 2);
    assert.equal(report.summary.bm25.recall_at_k, 1);
  });

  it("rejects an answer evidence session that has not yet happened", async () => {
    await assert.rejects(dataset([lme()], (file) => runLongMemEval({ file, topK: 2 })), /Evidence sessions unavailable at question time/);
  });

  it("rejects an answer ID absent from the provided sessions", async () => {
    const question = lme();
    question.answer_session_ids = ["absent"];
    await assert.rejects(dataset([question], (file) => runLongMemEval({ file, topK: 2 })), /Evidence sessions unavailable at question time/);
  });

  it("rejects duplicate session IDs instead of conflating older and newer evidence", async () => {
    const question = lme();
    question.haystack_session_ids = ["later", "later"];
    await assert.rejects(dataset([question], (file) => runLongMemEval({ file, topK: 2 })), /Duplicate haystack session ID/);
  });

  it("keeps valid as-of evidence and abstention queries evaluable", async () => {
    const question = lme();
    question.question_id = "valid";
    question.question_date = "2026-01-03T12:00:00Z";
    const abstention = lme();
    abstention.question_id = "synthetic_abs";
    abstention.answer_session_ids = [];
    const report = await dataset([question, abstention], (file) => runLongMemEval({ file, topK: 2 }));
    assert.equal(report.questions_evaluated, 2);
    assert.equal(report.summary.bm25.labelled_queries, 1);
    assert.equal(report.summary.bm25.recall_at_k, 1);
  });
});
