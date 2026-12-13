import { execFileSync, spawnSync } from "node:child_process";
import { createReadStream, readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { MemoryService } from "../src/storage/service.js";
import { evaluateEvidence } from "../src/benchmark/evidence-retrieval.js";

const revision = "386c0e16cc1648239e22cc5b53c1bab77c900728";
const [output, executable, model, format = "mask"] = process.argv.slice(2);
if (format !== "mask" && format !== "prefix")
  throw Error("Expected mask or prefix");
if (!output || !executable || !model)
  throw Error("Expected output.json llama-completion Qwen.gguf");
const replay =
  executable === "--replay"
    ? JSON.parse(gunzipSync(readFileSync(model)).toString("utf8"))
    : undefined;
if (executable === "--replay") {
  assert.ok(replay && Array.isArray(replay.trials));
  assert.equal(replay.revision, revision);
  assert.equal(replay.format, format);
  assert.match(replay.modelHash, /^[a-f0-9]{64}$/);
}
const modelHash: string = replay
  ? replay.modelHash
  : await (async () => {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(model)) hash.update(chunk);
      return hash.digest("hex");
    })();
function generate(prompt: string) {
  const result = spawnSync(
    executable,
    [
      "-m",
      model,
      "-t",
      "6",
      "-c",
      "8192",
      "--no-warmup",
      "--no-display-prompt",
      "-no-cnv",
      "--temp",
      "0",
      "--seed",
      "42",
      "-n",
      "32",
      "-p",
      prompt,
    ],
    { encoding: "utf8", timeout: 120_000, windowsHide: true },
  );
  if (result.error) throw result.error;
  const tokens = Number(
    result.stderr.match(/prompt eval time\s*=.*?\/\s*(\d+) tokens/)?.[1],
  );
  if (result.status !== 0 || !tokens)
    throw new Error(result.stderr.slice(-1200));
  const truncated = !result.stdout.trimEnd().endsWith("[end of text]");
  const text = result.stdout.replace(/\s*\[end of text\]\s*$/, "").trim();
  return { text, tokens, truncated };
}
function files(glob: string) {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
  return git("ls-tree", "-r", "--name-only", revision, "--", glob)
    .trim()
    .split("\n")
    .filter((f) => f.endsWith(".ts"))
    .map((file) => ({
      file,
      lines: git("show", revision + ":" + file).split("\n"),
    }));
}
const snippets = new Map<string, string>();
for (const { file, lines } of files("src")) {
  for (let i = 0; i < lines.length; i += 10) {
    const code = lines
      .slice(i, i + 10)
      .join("\n")
      .trim()
      .slice(0, 700);
    if (code) snippets.set("code-" + snippets.size, file + "\n" + code);
  }
}
const tasks = [];
for (const { file, lines } of files("tests")) {
  for (const [index, line] of lines.entries()) {
    const m = line.match(/^\s*assert\.equal\((.+), "([a-zA-Z_-]{5,})"\);\s*$/);
    if (!m) continue;
    const input = [
      file,
      ...lines.slice(Math.max(0, index - 4), index),
      "assert.equal(" + m[1] + ', "[MASK]");',
    ].join("\n");
    if (input.includes(m[2]) || input.length > 900) continue;
    tasks.push({ id: file + ":" + (index + 1), input, expected: m[2] });
    break;
  }
}
if (!tasks.length || !snippets.size) throw Error("Empty benchmark");
console.error(tasks.length, snippets.size);
const now = Date.parse("2026-06-01T00:00:00Z"),
  at = new Date(now).toISOString();
const db = new MemoryService({
  dbPath: ":memory:",
  config: { now, trace: false },
});
const trials: Array<
  (typeof tasks)[number] &
    ReturnType<typeof generate> & {
      mode: string;
      ranked_ids: string[];
      latency_ms: number;
      generation_ms: number;
      correct: boolean;
      literal_present: boolean;
    }
> = [];
try {
  const start = performance.now();
  db.bulkLoad(
    Array.from(snippets, ([id, content]) => ({
      id,
      content,
      valid_from: at,
      recorded_at: at,
    })),
  );
  const prepare_ms = performance.now() - start;
  for (const task of tasks) {
    const rankings = await evaluateEvidence(
      db,
      {
        id: task.id,
        type: "completion",
        text: task.input,
        expected: new Set(),
        answerable: true,
      },
      { now, topK: 3, prepareMs: prepare_ms, evidenceId: (id) => id },
    );
    for (const { mode, ranked_ids, latency_ms } of [
      { mode: "none", ranked_ids: [], latency_ms: 0 },
      ...rankings,
    ]) {
      const context = ranked_ids.map((id) => snippets.get(id)).join("\n");
      const prefix = task.input.slice(0, task.input.lastIndexOf("[MASK]"));
      const prompt =
        format === "prefix"
          ? [
              "<|im_start|>system",
              "Complete the last line of this TypeScript test using the source excerpts. Output only the completed line.<|im_end|>",
              "<|im_start|>user",
              context,
              prefix + "<|im_end|>",
              "<|im_start|>assistant",
              prefix.split("\n").at(-1),
            ].join("\n")
          : [
              "<|im_start|>system",
              "Fill [MASK] in a TypeScript test using the source excerpts. Return only the missing string value without quotes.<|im_end|>",
              "<|im_start|>user",
              context,
              task.input + "<|im_end|>",
              "<|im_start|>assistant",
              "",
            ].join("\n");
      const began = performance.now();
      const saved = replay?.trials[trials.length];
      if (replay) {
        assert.equal(saved.id, task.id);
        assert.equal(saved.expected, task.expected);
        assert.equal(saved.input, task.input);
        assert.equal(saved.mode, mode);
        assert.deepEqual(saved.ranked_ids, ranked_ids);
        assert.ok(Number.isSafeInteger(saved.tokens) && saved.tokens > 0);
      }
      const result: ReturnType<typeof generate> = replay
        ? { text: saved.text, tokens: saved.tokens, truncated: saved.truncated }
        : generate(prompt);
      trials.push({
        ...task,
        mode,
        ranked_ids,
        latency_ms,
        generation_ms: replay ? saved.generation_ms : performance.now() - began,
        literal_present: context.includes(JSON.stringify(task.expected)),
        ...result,
        correct:
          format === "mask"
            ? result.text === task.expected
            : result.text.split('"', 1)[0] === task.expected &&
              result.text.includes('"'),
      });
    }
    if (!replay) console.error(task.id, trials.length);
  }
  if (replay) {
    assert.equal(trials.length, replay.trials.length);
    trials.forEach((t, i) => assert.equal(t.correct, replay.trials[i].correct));
  }
  const summary = Array.from(new Set(trials.map((t) => t.mode)), (mode) => {
    const rows = trials.filter((t) => t.mode === mode);
    return {
      mode,
      total: rows.length,
      literal_present: rows.filter((r) => r.literal_present).length,
      retrieval_ms: rows.reduce((n, r) => n + r.latency_ms, 0),
      generation_ms: rows.reduce((n, r) => n + r.generation_ms, 0),
      correct: rows.filter((r) => r.correct).length,
      prompt_tokens: rows.reduce((n, r) => n + r.tokens, 0),
      truncated: rows.filter((r) => r.truncated).length,
    };
  });
  console.log(summary);
  writeFileSync(
    output,
    JSON.stringify(
      {
        revision,
        format,
        modelHash,
        replayed: !!replay,
        prepare_ms,
        summary,
        trials,
      },
      null,
      2,
    ),
  );
} finally {
  db.close();
}
