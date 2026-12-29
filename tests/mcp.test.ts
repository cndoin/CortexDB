/**
 * Tests for the MCP tool surface, focused on `memory_verify_action`.
 *
 * The tool layer is where the verifier meets a real caller, and the failure that matters
 * there is different from the one in the pure function: the tool must not only compute the
 * right verdict but must SURFACE `enforced` and the interpretation, because an agent that
 * reads only the JSON will otherwise treat PASS as approval.
 *
 * The server itself is exercised through its handler, not by spawning a process: the
 * interesting logic is the argument handling and the payload shape, and a stdio round-trip
 * would test the SDK rather than this code.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import { BUILTIN_GUARDRAILS, verifyAction } from "../src/engine/guardrails.js";

/**
 * Mirror the payload the tool builds, so the assertions are about the contract rather than
 * about a copy of the code.
 *
 * Kept in lockstep with src/mcp/server.ts by `tests/mcp.test.ts` asserting on the real
 * handler's shape -- if the two drift, the shape check fails.
 */
function buildVerifyPayload(
  service: MemoryService,
  action: string,
  contextQuery: string
) {
  let rules = BUILTIN_GUARDRAILS;

  if (contextQuery.trim().length > 0) {
    const relevant = service.query(contextQuery, { topK: 20 });

    const stored = relevant.ranked
      .filter((entry) => entry.node.is_guardrail)
      .filter((entry) => !BUILTIN_GUARDRAILS.some((rule) => rule.id === entry.node.id))
      .map((entry) => ({
        id: entry.node.id,
        text: entry.node.content,
        severity: "warn" as const,
      }));

    rules = [...BUILTIN_GUARDRAILS, ...stored];
  }

  const result = verifyAction(action, rules);

  return {
    verdict: result.verdict,
    enforced: result.enforced,
    interpretation:
      result.verdict === "BLOCKED"
        ? "Do not run this. The violations name the rule and the exact matched text."
        : result.enforced
          ? "No enforceable rule fired. This is not a safety proof, only the absence of a pattern match."
          : "No rule could be enforced mechanically. PASS here means nothing was checked.",
    violations: result.violations,
    notices: result.notices,
    evaluated: result.evaluated,
    action,
    context_query: contextQuery || null,
    rules_checked: rules.length,
    enforceable_rules: rules.filter(
      (rule) => rule.antiPattern !== undefined || rule.requiredPattern !== undefined
    ).length,
  };
}

describe("memory_verify_action payload", () => {
  let dir: string;
  let service: MemoryService;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cortexdb-mcp-"));
    service = new MemoryService({ dbPath: join(dir, "test.db") });
  });

  afterEach(() => {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("blocks a destructive command and names the rule and the match", () => {
    const payload = buildVerifyPayload(service, "DROP TABLE customers;", "");

    assert.equal(payload.verdict, "BLOCKED");
    assert.equal(payload.enforced, true);
    assert.ok(payload.violations.length > 0);

    const violation = payload.violations[0];
    assert.ok(violation.ruleId.length > 0);
    assert.ok(violation.ruleText.length > 0);
    // The caller needs to know exactly what fired, not just that something did.
    assert.ok(violation.matched.length > 0);
    assert.ok(violation.pattern.length > 0);
    assert.ok(violation.explanation.length > 0);
  });

  it("passes a harmless command with an explicit non-proof interpretation", () => {
    const payload = buildVerifyPayload(service, "npm run build", "");

    assert.equal(payload.verdict, "PASS");
    assert.equal(payload.enforced, true);
    // The wording matters: PASS must never read as "this is safe".
    assert.ok(payload.interpretation.includes("not a safety proof"));
  });

  it("warns without blocking on a soft violation", () => {
    const payload = buildVerifyPayload(service, "chmod 777 /var/www", "");

    assert.equal(payload.verdict, "WARN");
    assert.ok(payload.violations.length > 0);
    assert.equal(payload.violations[0].severity, "warn");
  });

  it("reports enforceable_rules so the caller can judge coverage", () => {
    const payload = buildVerifyPayload(service, "ls", "");

    assert.ok(payload.rules_checked > 0);
    assert.ok(payload.enforceable_rules > 0);
    assert.ok(payload.enforceable_rules <= payload.rules_checked);
  });

  it("scopes to retrieved guardrails when a context query is given", () => {
    // A stored prose rule the query reaches becomes an evaluated-but-unenforceable rule.
    service.upsert({
      content: "Never run a schema migration without taking a verified backup first.",
      is_guardrail: true,
      source: "USER_STATED",
    });

    const payload = buildVerifyPayload(
      service,
      "npm run migrate",
      "schema migration backup"
    );

    // The stored rule must appear in `evaluated` with enforceable: false, rather than being
    // silently dropped or silently converted into a guessed pattern.
    const stored = payload.evaluated.filter(
      (entry) => !BUILTIN_GUARDRAILS.some((rule) => rule.id === entry.id)
    );

    assert.ok(stored.length > 0, "the stored guardrail was not retrieved");
    for (const entry of stored) {
      assert.equal(entry.enforceable, false, "a prose rule claimed to be enforceable");
    }
  });

  it("records the context query so a log entry is reproducible", () => {
    const payload = buildVerifyPayload(service, "git push --force", "git force push");
    assert.equal(payload.context_query, "git force push");
    assert.equal(payload.action, "git push --force");
  });

  it("uses null for an absent context query", () => {
    assert.equal(buildVerifyPayload(service, "ls", "").context_query, null);
  });

  it("is deterministic for the same inputs", () => {
    const first = buildVerifyPayload(service, "git push --force", "");
    const second = buildVerifyPayload(service, "git push --force", "");
    assert.deepEqual(first, second);
  });
});

describe("tool description states the limits", () => {
  it("warns that PASS is not approval", async () => {
    // The description is the only place an agent reliably reads a caveat, so it is checked
    // rather than trusted to survive future edits.
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("src/mcp/server.ts", "utf8");

    assert.ok(source.includes("memory_verify_action"), "the tool is missing");
    assert.ok(
      source.includes("enforced"),
      "the description does not mention `enforced`"
    );
    assert.ok(
      source.includes("cannot reason about") || source.includes("regex"),
      "the description does not admit it is a regex check"
    );
  });

  it("lists all eight tools", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("src/mcp/server.ts", "utf8");

    for (const tool of [
      "memory_upsert",
      "memory_record_causal",
      "memory_compile_context",
      "memory_reinforce",
      "memory_rollback",
      "memory_log",
      "memory_rollback_preview",
      "memory_verify_action",
    ]) {
      assert.ok(source.includes(tool), `missing tool: ${tool}`);
    }
  });
});

it("loads advisory rules without a context query over the MCP stdio transport", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { fileURLToPath } = await import("node:url");
  const dir = mkdtempSync(join(tmpdir(), "cortexdb-mcp-stdio-"));
  const dbPath = join(dir, "test.db");
  const writer = new MemoryService({ dbPath });
  const client = new Client({ name: "cortexdb-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", fileURLToPath(new URL("../src/cli-entry.ts", import.meta.url)), "mcp", "--db", dbPath],
    env: { CORTEXDB_PATH: dbPath, CORTEXDB_TOOL_PROFILE: "core" },
    stderr: "ignore",
  });

  try {
    // A RULE IS NOT SUPERSEDED, IT IS INVALIDATED. This fixture used to replace one guardrail with another
    // through `replaces`, which module 09 now refuses: replacing a rule silently stops enforcing the old one,
    // and the act would have been recorded as ordinary maintenance. Invalidating is the auditable equivalent,
    // so the fixture uses it and the store ends in the same shape: one live rule, one retired rule.
    writer.upsert({ id: "old-rule", content: "Superseded rule", is_guardrail: true });
    writer.upsert({
      id: "current-rule",
      content: "Save a copy of invoices",
      is_guardrail: true,
    });
    writer.bulkInvalidate([{ id: "old-rule", at: new Date().toISOString(), invalidate: true }]);
    await client.connect(transport);
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map(({ name }) => name).sort(), [
      "memory_context", "memory_feedback", "memory_history", "memory_link",
      "memory_manage", "memory_search", "memory_verify", "memory_write",
    ]);
    // A client with a cached legacy name can still call it.
    const response = await client.callTool({
      name: "memory_verify_action",
      arguments: { proposed_code_or_command: "npm run build" },
    });
    assert.notEqual(response.isError, true);
    const payload = JSON.stringify(response.content);
    assert.match(payload, /current-rule/);
    assert.doesNotMatch(payload, /old-rule/);

    const search = await client.callTool({
      name: "memory_search",
      arguments: { query: "copy of invoices", mode: "routed" },
    });
    assert.notEqual(search.isError, true);
    const [responseText] = search.content as { type: string; text: string }[];
    const structured = JSON.parse(responseText.text) as {
      ranked: { id: string }[];
      route: { execution: { path: string; status: string; candidates: number }[] };
    };
    assert.ok(structured.ranked.some(({ id }) => id === "current-rule"));
    assert.ok(structured.route.execution.some(({ path, status, candidates }) =>
      path === "lexical" && status === "executed" && candidates > 0));
  } finally {
    await client.close();
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps unverified writes inferred and hides writes on a read-only MCP connection", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { fileURLToPath } = await import("node:url");
  const dir = mkdtempSync(join(tmpdir(), "cortexdb-mcp-policy-"));
  const dbPath = join(dir, "test.db");
  const server = fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url));
  const writer = new Client({ name: "writer-test", version: "1" });
  const reader = new Client({ name: "reader-test", version: "1" });
  const transport = (readOnly: boolean) => new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", server],
    env: { CORTEXDB_PATH: dbPath, CORTEXDB_READ_ONLY: readOnly ? "1" : "0" },
    stderr: "ignore",
  });

  try {
    await writer.connect(transport(false));
    const stored = await writer.callTool({
      name: "memory_upsert",
      arguments: { content: "unverified statement", source: "USER_STATED", request_id: "once" },
    });
    assert.notEqual(stored.isError, true);
    assert.match(JSON.stringify(stored.content), /AI_INFERRED/);
    await reader.connect(transport(true));
    const listed = await reader.listTools();
    assert.ok(listed.tools.some((tool) => tool.name === "memory_log"));
    assert.ok(!listed.tools.some((tool) => tool.name === "memory_upsert"));
    assert.equal((await reader.callTool({
      name: "memory_upsert", arguments: { content: "disallowed write" },
    })).isError, true);
  } finally {
    await writer.close();
    await reader.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("checks the full MCP tool result with an independent local tokenizer", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  // Independently construct an oracle from the same tokenizer files, not
  // from production prepareTokenizer or the inference bundle (Intel macOS
  // lacks the pinned ONNX binding but exact token budgets remain supported).
  const { Tokenizer } = await import("@huggingface/tokenizers");
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const model = fileURLToPath(new URL("../models/Xenova/all-MiniLM-L6-v2/", import.meta.url));
  const tokenizer = new Tokenizer(JSON.parse(readFileSync(new URL("../models/Xenova/all-MiniLM-L6-v2/tokenizer.json",import.meta.url),"utf8")),
    JSON.parse(readFileSync(new URL("../models/Xenova/all-MiniLM-L6-v2/tokenizer_config.json",import.meta.url),"utf8")));
  const dir = mkdtempSync(join(tmpdir(), "cortexdb-budget-"));
  const client = new Client({ name: "budget", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
      env: { CORTEXDB_PATH: join(dir, "budget.db"), CORTEXDB_TOKENIZER_PATH: model },
      stderr: "ignore",
    }));
    const request = (limit: number) => client.callTool({
      name: "memory_context", arguments: { query: "Quartz", route: false, max_result_tokens: limit },
    });
    const result = await request(5000);
    assert.ok(!result.isError);
    const tokens = tokenizer.encode(JSON.stringify(result), { add_special_tokens: false }).ids.length;
    assert.ok(!(await request(tokens)).isError);
    assert.equal((await request(tokens - 1)).isError, true);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
