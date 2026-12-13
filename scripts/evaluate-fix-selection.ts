// Only the two pinned repository versions of each source file are executable.
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  readFileSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  createReadStream,
} from "node:fs";
import { join } from "node:path";
import { MemoryService } from "../src/storage/service.js";
import { evaluateEvidence } from "../src/benchmark/evidence-retrieval.js";

const revision = "738bdb3367a0ff54963012301b2067cc4ee60f88";
const cases = [
  [
    "cdf380f64102c90b9f3cc41fe12ee1ad94f89e95",
    "sdk/client",
    "sdk-branches",
    "shares one handshake",
    "async initialize()",
    "Concurrent SDK initialize calls should use one handshake until the session closes.",
  ],
  [
    "7799177921c1c9c37aaa8945359ae9b39864e9df",
    "mcp/webhooks",
    "webhooks",
    "does not forward an opted-in body",
    "const response = await this.fetchImpl",
    "Webhook delivery must keep signed content on the original URL even after HTTP 307.",
  ],
  [
    "bb0d692a0818333217846ae8acbb2200537d3e40",
    "storage/retention",
    "retention",
    "refuses a non-numeric",
    "const entry = raw.trim()",
    "Retention policy parsing must reject missing durations and extra topic segments.",
  ],
  [
    "bb0d692a0818333217846ae8acbb2200537d3e40",
    "mcp/handlers",
    "handler-branches",
    "reports a retention plan",
    'case "retention":',
    "Retention plan guidance must distinguish reversible archive decisions from permanent deletion.",
  ],
];
const [output, exe, model] = process.argv.slice(2);
if (!output || !exe || !model)
  throw Error("Expected output.json llama-completion Qwen.gguf");
const replay =
  exe === "--replay" ? JSON.parse(readFileSync(model, "utf8")) : undefined;
if (exe === "--replay") assert.equal(replay?.revision, revision);
const modelHash: string = replay
  ? replay.modelHash
  : await (async () => {
      const hash = createHash("sha256");
      for await (const buf of createReadStream(model)) hash.update(buf);
      return hash.digest("hex");
    })();
const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const dir = mkdtempSync(join(process.cwd(), ".fix-selection-"));
const now = Date.parse("2026-06-01T00:00:00Z");
const at = new Date(now).toISOString();
const trials: Array<{
  path: string;
  mode: string;
  ranked_ids: string[];
  reverse: boolean;
  text: string;
  ms: number;
  tokens: number;
  passed: boolean;
}> = [];
const checks: Array<{
  path: string;
  before: string;
  pattern: string;
  success: boolean;
  sourceHash: string;
}> = [];
try {
  const archive = execFileSync(
    "git",
    [
      "archive",
      "--format=tar",
      revision,
      "src",
      "tests",
      "package.json",
      "tsconfig.json",
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  execFileSync("tar", ["-xf", "-", "-C", dir], { input: archive });
  for (const [before, file, test, pattern, marker, issue] of cases) {
    const path = "src/" + file + ".ts";
    const versions = [before, revision].map((ref) =>
      git("show", ref + ":" + path),
    );
    const examples = versions.map((source, i) => {
      assert.ok(source.includes(marker));
      writeFileSync(join(dir, path), source);
      const run = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--test",
          "--test-reporter=tap",
          "--test-name-pattern=" + pattern,
          "tests/" + test + ".test.ts",
        ],
        { cwd: dir, encoding: "utf8", timeout: 60000, windowsHide: true },
      );
      const output = run.stdout + "\n" + run.stderr;
      assert.equal(run.status, i ? 0 : 1, output.slice(-1200));
      assert.ok(
        output.includes(pattern) && /# tests 1\b/.test(output),
        output.slice(-1000),
      );
      if (!i) assert.ok(output.includes("ERR_ASSERTION"), output.slice(-1000));
      checks.push({
        path,
        before,
        pattern,
        success: run.status === 0,
        sourceHash: createHash("sha256").update(source).digest("hex"),
      });
      return source
        .slice(source.indexOf(marker))
        .split("\n")
        .slice(0, 19)
        .join("\n");
    });
    const db = new MemoryService({
      dbPath: ":memory:",
      config: { now, trace: false },
    });
    try {
      const entries = git(
        "log",
        "--no-merges",
        "--format=%H%x09%s",
        before,
        "--",
        "src",
      )
        .trim()
        .split("\n")
        .map((line) => ({
          id: line.slice(0, 40),
          content: line.slice(41),
          recorded_at: at,
          valid_from: at,
        }));
      db.bulkLoad(entries);
      const memory = new Map(entries.map((r) => [r.id, r.content]));
      const ranks = await evaluateEvidence(
        db,
        {
          id: path,
          type: "fix",
          text: issue,
          expected: new Set(),
          answerable: true,
        },
        { now, topK: 4, prepareMs: 0, evidenceId: (id) => id },
      );
      for (const { mode, ranked_ids } of [
        { mode: "none", ranked_ids: [] },
        ...ranks,
      ]) {
        const notes = ranked_ids.map((id) => memory.get(id)).join("\n");
        for (const reverse of [false, true]) {
          const [a, b] = reverse ? [examples[1], examples[0]] : examples;
          const prompt = [
            "<|im_start|>system",
            "Choose which TypeScript implementation meets the requirement. Return A or B only.<|im_end|>",
            "<|im_start|>user",
            notes,
            issue,
            "A:",
            a,
            "B:",
            b,
            "<|im_end|>",
            "<|im_start|>assistant",
            "",
          ].join("\n");
          const recorded = replay?.trials[trials.length];
          if (replay) {
            assert.deepEqual(
              [path, mode, ranked_ids, reverse],
              [
                recorded.path,
                recorded.mode,
                recorded.ranked_ids,
                recorded.reverse,
              ],
            );
          }
          const { ms, text, tokens } = replay
            ? recorded
            : (() => {
                const start = performance.now();
                const run = spawnSync(
                  exe,
                  [
                    "-m",
                    model,
                    "-t",
                    "6",
                    "-c",
                    "4096",
                    "--no-warmup",
                    "--no-display-prompt",
                    "-no-cnv",
                    "--temp",
                    "0",
                    "--seed",
                    "42",
                    "-n",
                    "4",
                    "-p",
                    prompt,
                  ],
                  { encoding: "utf8", timeout: 120000, windowsHide: true },
                );
                const ms = performance.now() - start;
                assert.equal(run.status, 0, run.stderr.slice(-500));
                const text = run.stdout
                  .replace(/\s*\[end of text\]\s*$/, "")
                  .trim();
                const tokens = Number(
                  run.stderr.match(
                    /prompt eval time\s*=.*?\/\s*(\d+) tokens/,
                  )?.[1],
                );
                assert.ok(tokens > 0);

                return { ms, text, tokens };
              })();
          const chosen =
            text === "A"
              ? Number(reverse)
              : text === "B"
                ? Number(!reverse)
                : -1;
          trials.push({
            path,
            mode,
            ranked_ids,
            reverse,
            text,
            ms,
            tokens,
            passed: chosen >= 0 && checks[checks.length - 2 + chosen].success,
          });
        }
      }
    } finally {
      db.close();
    }
    console.error(path, trials.length);
  }
  const summary = Array.from(new Set(trials.map((t) => t.mode))).map((mode) => {
    const rows = trials.filter((t) => t.mode === mode);
    return {
      mode,
      passed: rows.filter((t) => t.passed).length,
      both_orders: cases.filter(
        ([, file]) =>
          rows.filter((t) => t.path === "src/" + file + ".ts" && t.passed)
            .length === 2,
      ).length,
      tokens: rows.reduce((n, t) => n + t.tokens, 0),
    };
  });
  if (replay) {
    assert.deepEqual(checks, replay.checks);
    assert.deepEqual(trials, replay.trials);
    assert.deepEqual(summary, replay.summary);
  }
  writeFileSync(
    output,
    JSON.stringify(
      { revision, replayed: !!replay, modelHash, checks, trials, summary },
      null,
      2,
    ),
  );
  console.log(summary);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
