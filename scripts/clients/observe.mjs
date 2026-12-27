import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const [db, log] = process.argv.slice(2);
import { fileURLToPath } from "node:url";
const repo = fileURLToPath(new URL("../../", import.meta.url));
const env = { ...process.env };
for (const key of Object.keys(env))
  if (/^CORTEXDB_/i.test(key)) delete env[key];
Object.assign(env, {
  CORTEXDB_TOOL_PROFILE: "core",
  CORTEXDB_NEURAL: "0",
  HF_HUB_OFFLINE: "1",
  TRANSFORMERS_OFFLINE: "1",
});
const child = spawn(
  process.execPath,
  [repo + "/dist/cli.js", "mcp", "--db", db],
  { cwd: repo, env, stdio: ["pipe", "pipe", "inherit"] },
);
const ids = new Map();
let serial = 0;
function observe(side, line) {
  try {
    const packet = JSON.parse(line);
    if (side === "request" && packet.id !== undefined)
      ids.set(packet.id, { method: packet.method, serial: ++serial });
    const m = side === "request" ? packet.method : ids.get(packet.id)?.method;
    const output = {
      side,
      pid: process.pid,
      serial: ids.get(packet.id)?.serial,
      method: m,
      protocol:
        packet.params?.protocolVersion ??
        packet.result?.protocolVersion ??
        packet.params?._meta?.["io.modelcontextprotocol/protocolVersion"] ??
        packet.result?._meta?.["io.modelcontextprotocol/protocolVersion"],
      client:
        packet.params?.clientInfo?.name ??
        packet.params?._meta?.["io.modelcontextprotocol/clientInfo"]?.name,
      tool: packet.method === "tools/call" ? packet.params.name : undefined,
      tools: packet.result?.tools?.map((tool) => tool.name),
      ok:
        side === "response"
          ? !!packet.result && !packet.error && !packet.result.isError
          : undefined,
    };
    if (side === "response") ids.delete(packet.id);
    appendFileSync(log, JSON.stringify(output) + "\n");
  } catch {}
}
createInterface({ input: process.stdin })
  .on("line", (line) => {
    observe("request", line);
    child.stdin.write(line + "\n");
  })
  .on("close", () => child.stdin.end());
createInterface({ input: child.stdout }).on("line", (line) => {
  observe("response", line);
  process.stdout.write(line + "\n");
});
child.on("exit", (code) => {
  process.stdin.pause();
  process.exitCode = code ?? 1;
});
