// Run a single evaluation against a local GGUF without a permanent model daemon.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [prefix, file, ...options] = process.argv.slice(2);
if (!prefix || !file || options.some(option => option !== "--additional")) {
  throw new Error("Usage: node scripts/check-gguf-extraction.mjs <npm-prefix> <model.gguf> [--additional]");
}
const runtime = resolve(prefix, "node_modules/node-llama-cpp/dist/index.js");
const { getLlama, LlamaChatSession } = await import(pathToFileURL(runtime).href);
const llama = await getLlama({ gpu: false, build: "never" });
const model = await llama.loadModel({ modelPath: resolve(file) });
const grammar = await llama.createGrammarForJsonSchema({
  type: "object", properties: { lines: { type: "array", items: { type: "integer" }, maxItems: 20 } },
  required: ["lines"],
});

let busy = false;
const server = createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/chat/completions" || busy) {
    res.writeHead(400).end();
    return;
  }
  busy = true;
  let context;
  try {
    let body = "";
    req.setEncoding("utf8");
    for await (const part of req) {
      body += part;
      if (body.length > 16384) throw new Error("Unexpected input size");
    }
    const { messages } = JSON.parse(body);
    context = await model.createContext({ contextSize: 2048, threads: 4 });
    const session = new LlamaChatSession({
      contextSequence: context.getSequence(), systemPrompt: messages[0].content,
    });
    const content = await session.prompt(messages[1].content, { temperature: 0, grammar, maxTokens: 256 });
    console.log("Raw model selection", content);
    await context.dispose();
    context = undefined;
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  } catch {
    res.writeHead(500).end();
  } finally {
    if (context) await context.dispose();
    busy = false;
  }
});

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const args = ["scripts/check-local-extraction.mjs", "local-gguf", String(server.address().port), ...options];
  const child = spawn(process.execPath, args, { stdio: "inherit", windowsHide: true });
  const [code] = await once(child, "close");
  process.exitCode = code ?? 1;
} finally {
  server.closeAllConnections();
  server.close();
  await model.dispose();
  await llama.dispose();
}
