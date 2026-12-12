import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { corpus, loadLoCoMo } from "../src/benchmark/locomo.js";
import { prepareTokenizer } from "../src/engine/local-tokenizer.js";
import { MemoryService } from "../src/storage/service.js";

function normalize(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\b(a|an|the)\b/g, " ").trim().replace(/ +/g, " ");
}

const [file, output, executable, model] = process.argv.slice(2);
const countTokens = await prepareTokenizer();
if (!file || !output || !executable || !model || !countTokens) {
  throw new Error("Set CORTEXDB_TOKENIZER_PATH and supply locomo10.json, output.json, llama-completion and Qwen GGUF paths.");
}

function answer(question: string, context: string, reference: string) {
  const prompt = [
    "<|im_start|>system",
    "Answer using the conversation excerpts. Return only the shortest answer phrase, or UNKNOWN if missing.<|im_end|>",
    "<|im_start|>user",
    context,
    `Question: ${question}<|im_end|>`,
    "<|im_start|>assistant",
    "",
  ].join("\n");
  const result = spawnSync(executable, [
    "-m", model, "-t", "6", "-c", "8192", "--no-warmup", "--no-display-prompt", "-no-cnv",
    "--temp", "0", "--seed", "42", "-n", "32", "-p", prompt,
  ], { encoding: "utf8", timeout: 120_000, windowsHide: true });
  if (result.error) throw result.error;
  const tokens = Number(result.stderr.match(/prompt eval time\s*=.*?\/\s*(\d+) tokens/)?.[1]);
  if (result.status !== 0 || !tokens) throw new Error(result.stderr.slice(-1200));
  const truncated = !result.stdout.trimEnd().endsWith("[end of text]");
  const text = result.stdout.replace(/\s*\[end of text\]\s*$/, "").trim();
  return { text, tokens, correct: normalize(text) === normalize(reference), truncated };
}
const { sha256, samples } = loadLoCoMo(file);
const trials = [];
for (const sample of samples) {
  const { rows, now } = corpus(sample);
  const service = new MemoryService({ dbPath: ":memory:", config: { now, trace: false } });
  try {
    service.bulkLoad(rows);
    const questions = sample.qa.map((q, index) => ({ ...q, index })).filter((q) => q.category === 4);
    for (let i = 0; i < Math.min(10, questions.length); i++) {
      const q = questions[Math.floor((i + 0.5) * questions.length / Math.min(10, questions.length))];
      if (q.answer === undefined || !normalize(String(q.answer))) throw new Error("Missing reference answer");
      const compile = (maxTokens: number) => service.compileForResponse(q.question, {
        now, maxTokens, topK: 20, countTokens, tokenizerName: "local",
      });
      const full = compile(8192);
      const compact = compile(Math.ceil(full.responseTokens * 0.6));
      const baseline = answer(q.question, full.text, String(q.answer));
      const compressed = answer(q.question, compact.text, String(q.answer));
      trials.push({
        sample: sample.sample_id, index: q.index, baseline, compressed,
        full_response_tokens: full.responseTokens, compact_response_tokens: compact.responseTokens,
        compact_verdict: compact.verdict,
      });
    }
    console.error(`Completed ${trials.length} paired questions`);
  } finally {
    service.close();
  }
}
const summary = {
  sha256, pairs: trials.length,
  baseline_correct: trials.filter((row) => row.baseline.correct).length,
  compressed_correct: trials.filter((row) => row.compressed.correct).length,
  lost: trials.filter((row) => row.baseline.correct && !row.compressed.correct).length,
  gained: trials.filter((row) => !row.baseline.correct && row.compressed.correct).length,
  baseline_tokens: trials.reduce((total, row) => total + row.baseline.tokens, 0),
  compressed_tokens: trials.reduce((total, row) => total + row.compressed.tokens, 0),
};
writeFileSync(output, JSON.stringify({ summary, trials }, null, 2));
console.log(summary);
