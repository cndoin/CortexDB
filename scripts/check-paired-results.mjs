import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";

const folder = new URL(
  "../docs/benchmarks/results/2026-12-14/",
  import.meta.url,
);
const read = (name) => readFileSync(new URL(name, folder));
const manifest = JSON.parse(read("manifest.json"));
const hash = (b) => createHash("sha256").update(b).digest("hex");
const load = (name) => {
  const file = name + ".json.gz";
  const bytes = read(file);
  assert.equal(hash(bytes), manifest.files[file].sha256, file);
  return JSON.parse(gunzipSync(bytes));
};
const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;
const equal = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, a + " != " + b);
const recall = (top, positives) => {
  assert.equal(new Set(top).size, top.length);
  assert.ok(top.length <= 10 && positives.length);
  return top.filter((id) => positives.includes(id)).length / positives.length;
};
const first = load("a60766c");
for (const report of [first, load("a60766c-direct")]) {
  assert.equal(report.per_query.length, 510);
  for (const name of ["TC-SynPPR", "CortexRouter-RRF"]) {
    const scores = report.per_query.map((q, i) => {
      assert.equal(q.query, first.per_query[i].query);
      const row = q.per_system[name];
      assert.equal(row.stale_leak, 0);
      return row.recall;
    });
    equal(
      Math.round(mean(scores) * 10000) / 100,
      report.systems.find((s) => s.name === name).recall_at_10,
    );
  }
}
const mask = load("mask");
for (const report of [mask, load("prefix")]) {
  assert.equal(report.trials.length, 184);
  assert.equal(report.modelHash, mask.modelHash);
  for (const [i, t] of report.trials.entries()) {
    const original = mask.trials[i];
    assert.deepEqual(
      [t.id, t.expected, t.mode, t.ranked_ids],
      [original.id, original.expected, original.mode, original.ranked_ids],
    );
    assert.equal(
      t.correct,
      report.format === "mask"
        ? t.text === t.expected
        : t.text.startsWith(t.expected + '"'),
    );
  }
  for (const row of report.summary) {
    const rows = report.trials.filter((t) => t.mode === row.mode);
    assert.equal(new Set(rows.map((t) => t.id)).size, 46);
    assert.equal(rows.filter((t) => t.correct).length, row.correct);
    assert.equal(
      rows.reduce((s, t) => s + t.tokens, 0),
      row.prompt_tokens,
    );
  }
}
const fixes = JSON.parse(read("fixes.json"));
assert.equal(hash(read("fixes.json")), manifest.files["fixes.json"].sha256);
assert.equal(fixes.modelHash, mask.modelHash);
assert.equal(fixes.checks.length, 8);
assert.equal(fixes.trials.length, 32);
for (const t of fixes.trials) {
  const pair = fixes.checks.filter((c) => c.path === t.path);
  assert.deepEqual(
    pair.map((c) => c.success),
    [false, true],
  );
  assert.equal(t.passed, t.text === (t.reverse ? "A" : "B"));
}
const seen = new Set();
const live = load("held-paired");
for (const [file, reference] of [
  ["t2-paired", "t2-fused"],
  ["held-replay", "held-fused"],
]) {
  const report = load(file),
    baseline = load(reference);
  assert.equal(
    hash(gunzipSync(read(file + ".json.gz"))),
    baseline.cortex_sha256,
  );
  assert.equal(report.sha256, baseline.input_sha256);
  assert.equal(baseline.trials.length, 256);
  for (const row of baseline.trials) {
    assert.ok(!seen.has(row.id));
    seen.add(row.id);
  }
  for (const summary of report.summary) {
    const rows = report.trials.filter((t) => t.mode === summary.mode);
    assert.equal(rows.length, 256);
    for (const [i, t] of rows.entries()) {
      const ref = baseline.trials[i];
      assert.equal(t.id, ref.id);
      equal(recall(t.top, t.positives), t.recall);
      for (const r of [ref, ref.bm25, ref.rrf])
        equal(recall(r.top, t.positives), r.recall);
      if (report.replayed && t.mode !== "han") {
        assert.deepEqual(
          t.top,
          live.trials.find((x) => x.id === t.id && x.mode === t.mode).top,
        );
      }
    }
    equal(mean(rows.map((t) => t.recall)), summary.known_recall_at_10);
  }
  equal(
    mean(baseline.trials.map((t) => t.recall)),
    baseline.summary.known_recall_at_10,
  );
  for (const mode of ["bm25", "rrf"])
    equal(
      mean(baseline.trials.map((t) => t[mode].recall)),
      baseline.summary.lexical_and_fused_recall_at_10[mode],
    );
}
console.log(
  "Verified paired synthetic, completion and Chinese retrieval archives",
);
