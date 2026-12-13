// End-to-end bilingual selection probe. Only fixed synthetic documents go to the loopback model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listCandidates } from "../dist/storage/candidate-review.js";
import { MemoryService } from "../dist/storage/service.js";

const [model, port = "11434"] = process.argv.slice(2);
assert.ok(model, "Usage: node scripts/check-local-extraction.mjs <model> [port]");
const cases = [
  ["en", ["We decided to use SQLite for indexing.", "Good morning!", "The nightly build passed all 32 tests.", "Could we try Redis someday?", "The HTTP service listens on port 7333."], [1, 3, 5]],
  ["zh", ["大家好！", "项目决定使用本地数据库。", "服务端口配置为 7333。", "以后要不要换数据库？", "本次回归测试全部通过。"], [2, 3, 5]],
  ["incident", ["Did the retry fix the outage?", "The deployment failed because the migration timed out.", "We reverted the migration and restored service.", "Thanks!"], [2, 3]],
  ["planning", ["要不要启用缓存？", "团队已确认下周迁移到新集群。", "实际迁移因磁盘容量不足而失败。", "稍后再聊。"], [2, 3]],
  ["empty", ["Hi!", "谢谢！", "What should we do next?", "今天聊什么？"], []],
];
let hits = 0, total = 0, extras = 0;
const additional = [
  ["release", ["Hello!", "The release was rolled back after three failing smoke tests.", "The build artifact is signed with the release key.", "Can you share a link?"], [2, 3]],
  ["storage", ["备份任务每天凌晨三点执行。", "是否改为每周一次？", "生产环境的备份保留期限为三十天。", "好的。"], [1, 3]],
  ["mixed", ["Redis is now the primary cache.", "缓存集群已迁移到深圳。", "What is the new TTL?", "感谢。"], [1, 2]],
  ["decision", ["We agreed to retire the legacy queue.", "The replacement processes 200 requests per second.", "Could you review it tomorrow?"], [1, 2]],
  ["chatter", ["Hello there!", "收到。", "Any news?", "请问进展如何？"], []],
];
if (process.argv.includes("--additional")) cases.splice(0, cases.length, ...additional);
const dir = mkdtempSync(join(tmpdir(), "cortex-selection-"));
try {
  for (const [name, lines, expected] of cases) {
    const file = join(dir, name + ".md");
    const dbPath = join(dir, name + ".db");
    writeFileSync(file, lines.join("\n"));
    const output = execFileSync(process.execPath, ["dist/cli.js", "capture-local-model", file, "--model", model,
      "--port", port, "--queue", "--db", dbPath], { encoding: "utf8", timeout: 60000 });
    const { review } = JSON.parse(output);
    const service = new MemoryService({ dbPath });
    try {
      const { entries } = listCandidates(service, "pending", "", 25);
      assert.equal(review.created, entries.length);
      assert.equal(service.allNodesAsNodes().length, 0);
      const selected = entries.map(item => {
        const index = Number(item.provenance.split(":").at(-1));
        assert.ok(lines[index - 1] && lines[index - 1] === item.content);
        return index;
      }).sort((a, b) => a - b);
      hits += selected.filter(i => expected.includes(i)).length;
      total += expected.length;
      extras += selected.filter(i => !expected.includes(i)).length;
      console.log(JSON.stringify({ name, expected, selected, missed: expected.filter(i => !selected.includes(i)),
        extra: selected.filter(i => !expected.includes(i)) }));
    } finally {
      service.close();
    }
  }
  console.log(JSON.stringify({ model, hits, total, extras, recall: hits / total,
    precision: hits + extras ? hits / (hits + extras) : null }));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
