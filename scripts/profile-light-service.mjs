/** Run after build:cli. Measure a fresh compiled REST process, including request and response handling. */
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

async function run() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-light-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CORTEXDB_|^NODE_OPTIONS$/i.test(k)));
  const probe = 'process.on("message", () => process.send(process.memoryUsage().rss))';
  const start = performance.now();
  const child = fork("dist/cli.js", ["serve", "--db", join(dir, "empty.db"), "--port", "0"], {
    env: { ...env, CORTEXDB_MEMORY_MODE: "low" }, silent: true,
    execArgv: ["--import", "data:text/javascript," + encodeURIComponent(probe)],
  });
  const closed = once(child, "close");
  const timer = setTimeout(() => child.kill(), 15000);
  try {
    child.stderr.pipe(process.stderr);
    let log = "";
    for await (const part of child.stdout) {
      log += part;
      const url = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (!url) continue;
      const response = await fetch(url + "/health", { signal: AbortSignal.timeout(3000) });
      if (!response.ok) throw new Error("Unhealthy process");
      await response.json();
      const readyMs = performance.now() - start;
      await sleep(1000);
      const reading = once(child, "message", { signal: AbortSignal.timeout(3000) });
      child.send("rss");
      const [rss] = await reading;
      return { readyMs: Math.round(readyMs), rssBytes: rss, rssMiB: +(rss / 1048576).toFixed(2) };
    }
    throw new Error("Server exited before readiness");
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed;
    rmSync(dir, { recursive: true, force: true });
  }
}

const rows = [];
for (let i = 0; i < 3; i++) rows.push(await run());
console.log(JSON.stringify({ node: process.version, platform: process.platform, rows }));
if (rows.some(row => row.readyMs > 2000 || row.rssBytes > 100000000)) process.exitCode = 1;
