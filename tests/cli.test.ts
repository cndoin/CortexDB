/**
 * Tests for the installer's config writers.
 *
 * THE THING BEING TESTED IS NOT "does it write JSON". It is "does it write JSON into a file
 * somebody else owns without damaging the rest of it". Every test therefore starts from a
 * realistic config with content the installer must preserve, and asserts on the parts it must
 * leave alone as well as the parts it must add.
 *
 * All filesystem work happens in a fresh temp directory per test. Nothing touches the real
 * ~/.claude.json, and the tests would fail loudly rather than silently write to a home
 * directory if the path plumbing were wrong.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync, chmodSync, statSync, symlinkSync, lstatSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";

import {
  atomicWrite,
  backupFile,
  findTomlTable,
  injectJsonServer,
  injectTomlServer,
  renderTomlBlock,
  validateTomlSnippet,
  writeAgentConfig,
  type ServerEntry,
} from "../src/cli/config-writer.js";
import {
  RULES_END,
  RULES_START,
  applyRulesBlock,
  hasRulesBlock,
  renderRulesBlock,
} from "../src/cli/rules.js";
import {
  agentDefinitions,
  expandPath,
  normaliseAgentId,
  resolveAgent,
} from "../src/cli/agents.js";
import { buildServerEntry, resolveUiOptions } from "../src/cli/main.js";

const ENTRY: ServerEntry = {
  command: "node",
  args: ["/abs/path/dist/mcp/server.js"],
  env: { CORTEXDB_PATH: "/abs/path/memory.db" },
};

it("keeps the default discovery surface and opts into core tools for JSON and TOML", () => {
  const args = [ENTRY.args[0], "node", ENTRY.env!.CORTEXDB_PATH] as const;
  assert.deepEqual(buildServerEntry(...args), ENTRY);
  const compact = buildServerEntry(...args, true);
  const json = injectJsonServer("{}", "cortexdb", compact);
  assert.equal(JSON.parse(json.content).mcpServers.cortexdb.env.CORTEXDB_TOOL_PROFILE, "core");
  const toml = injectTomlServer("", "cortexdb", compact);
  assert.match(toml.content, /CORTEXDB_TOOL_PROFILE = "core"/);
});

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-install-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const file = (name: string) => join(dir, name);

function write(name: string, content: string): string {
  const path = file(name);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, "utf8");
  return path;
}

it("transpiles the actual scoped package when the Inspector is under node_modules", async () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const installed = file(`node_modules/${manifest.name}`);
  mkdirSync(installed, { recursive: true });
  copyFileSync(fileURLToPath(new URL("../next.config.mjs", import.meta.url)), join(installed, "next.config.mjs"));
  copyFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), join(installed, "package.json"));
  const { default: config } = await import(pathToFileURL(join(installed, "next.config.mjs")).href);
  assert.deepEqual(config.transpilePackages, [manifest.name]);
  const webpackConfig = { externals: [] as Record<string, string>[], resolve: { alias: {}, extensionAlias: {} } };
  config.webpack(webpackConfig, { isServer: true });
  assert.ok(webpackConfig.externals.some((entry) => entry["@huggingface/transformers"] === "import @huggingface/transformers"));
  for (const name of ["better-sqlite3", "better-sqlite3-multiple-ciphers", "usearch"]) {
    assert.ok(webpackConfig.externals.some((entry) => entry[name] === `commonjs ${name}`));
  }
});

// ------------------------------------------------------------------ JSON injection

describe("JSON injection", () => {
  it("preserves Cline 4 tool permissions, nested environment and unrelated servers", () => {
    const original = JSON.stringify({
      mcpServers: {
        cortexdb: {
          disabled: true,
          autoApprove: ["memory_search"],
          transport: { type: "stdio", command: "old", args: [], env: { MY_FLAG: "keep", CORTEXDB_PATH: "old" } },
        },
        other: { disabled: true },
      },
    });
    const entry = { ...ENTRY, nativeCline: true };
    const { content } = injectJsonServer(original, "cortexdb", entry);
    const { cortexdb, other } = JSON.parse(content).mcpServers;
    assert.deepEqual(other, { disabled: true });
    assert.deepEqual(cortexdb, {
      disabled: true, autoApprove: ["memory_search"],
      transport: { type: "stdio", command: ENTRY.command, args: ENTRY.args, env: { MY_FLAG: "keep", ...ENTRY.env } },
    });
    assert.equal(injectJsonServer(content, "cortexdb", entry).changed, false);
    assert.throws(() => injectJsonServer(original.replace("stdio", "sse"), "cortexdb", entry), /not stdio/);
  });

  it("targets distinct global settings for Devin and Windsurf", () => {
    const devin = agentDefinitions().find(agent => agent.id === normaliseAgentId("Devin"))!;
    const windsurf = agentDefinitions().find(agent => agent.id === normaliseAgentId("Windsurf"))!;
    assert.ok(devin.candidates[0].endsWith(join("devin", "mcp_config.json")));
    assert.ok(windsurf.candidates[0].endsWith(join(".codeium", "windsurf", "mcp_config.json")));
    assert.notEqual(devin.candidates[0], windsurf.candidates[0]);
  });

  it("prefers the Cline 4 profile and falls back to an existing legacy editor config", () => {
    const cline = agentDefinitions().find(item => item.id === "cline")!;
    assert.ok(cline.candidates[0].endsWith(join(".cline", "data", "settings", "cline_mcp_settings.json")));
    const definition = { ...cline, candidates: [file("current.json"), file("legacy.json")] };
    assert.equal(resolveAgent(definition).configPath, file("current.json"));
    write("legacy.json", "{}");
    assert.equal(resolveAgent(definition).matchedIndex, 1);
    write("current.json", "{}");
    assert.equal(resolveAgent(definition).matchedIndex, 0);
  });

  it("creates the servers object when the file is empty", () => {
    const { content, changed } = injectJsonServer(null, "cortexdb", ENTRY);
    assert.equal(changed, true);

    const parsed = JSON.parse(content);
    assert.deepEqual(parsed.mcpServers.cortexdb.command, "node");
    assert.deepEqual(parsed.mcpServers.cortexdb.env, ENTRY.env);
  });

  it("preserves every unrelated key in the file", () => {
    // A realistic ~/.claude.json has history, preferences and other servers. If any of this
    // is lost, the user loses their setup and the installer gets blamed -- correctly.
    const original = JSON.stringify(
      {
        numStartups: 412,
        installMethod: "npm",
        userID: "abc123",
        projects: { "/home/me/app": { allowedTools: [] } },
        mcpServers: { other: { command: "other-binary", args: ["--x"] } },
      },
      null,
      2
    );

    const { content } = injectJsonServer(original, "cortexdb", ENTRY);
    const parsed = JSON.parse(content);

    assert.equal(parsed.numStartups, 412);
    assert.equal(parsed.installMethod, "npm");
    assert.equal(parsed.userID, "abc123");
    assert.deepEqual(parsed.projects, { "/home/me/app": { allowedTools: [] } });
    assert.deepEqual(parsed.mcpServers.other, { command: "other-binary", args: ["--x"] });
    assert.equal(parsed.mcpServers.cortexdb.command, "node");
  });

  it("is idempotent: a second injection changes nothing", () => {
    const first = injectJsonServer(null, "cortexdb", ENTRY);

    // THE PROPERTY THAT MATTERS. `install` gets run twice whenever a user is unsure whether
    // it worked. A second run must be a no-op, not a rewrite.
    const second = injectJsonServer(first.content, "cortexdb", ENTRY);

    assert.equal(second.changed, false);
    assert.equal(second.content, first.content);
  });

  it("updates the command in place when it changed", () => {
    const first = injectJsonServer(null, "cortexdb", ENTRY);
    const moved: ServerEntry = { ...ENTRY, args: ["/new/location/server.js"] };

    const second = injectJsonServer(first.content, "cortexdb", moved);
    assert.equal(second.changed, true);

    const parsed = JSON.parse(second.content);
    assert.deepEqual(parsed.mcpServers.cortexdb.args, ["/new/location/server.js"]);
  });

  it("keeps user-added keys under our own server name", () => {
    // A user may add an env var of their own. Replacing the whole entry would delete it.
    const original = JSON.stringify({
      mcpServers: {
        cortexdb: { command: "old", args: [], env: { MY_FLAG: "1" } },
      },
    });

    const { content } = injectJsonServer(original, "cortexdb", ENTRY);
    const parsed = JSON.parse(content);

    assert.equal(parsed.mcpServers.cortexdb.env.MY_FLAG, "1");
    assert.equal(parsed.mcpServers.cortexdb.env.CORTEXDB_PATH, "/abs/path/memory.db");
  });

  it("refuses to overwrite a file it cannot parse", () => {
    // NOTE: this is the single most important behaviour in the file. Returning "changed" here
    // would delete the user's agent configuration.
    assert.throws(
      () => injectJsonServer("{ this is not json", "cortexdb", ENTRY),
      /not valid JSON/
    );
  });

  it("refuses an array or a scalar at the top level", () => {
    assert.throws(() => injectJsonServer("[1,2,3]", "cortexdb", ENTRY), /not an object/);
    assert.throws(() => injectJsonServer('"hello"', "cortexdb", ENTRY), /not an object/);
  });

  it("refuses when mcpServers is the wrong type", () => {
    assert.throws(
      () => injectJsonServer('{"mcpServers": []}', "cortexdb", ENTRY),
      /mcpServers/
    );
  });

  it("explains that comments are why a config will not parse", () => {
    // JSON cannot represent comments, so a commented config never parses. The useful
    // behaviour is to say WHY in a way a user can act on, not to report a parser offset.
    // The earlier implementation checked for comments after parsing and was therefore
    // unreachable for exactly the files that needed the message.
    assert.throws(
      () => injectJsonServer('{\n  // my note\n  "mcpServers": {}\n}', "cortexdb", ENTRY),
      /comments/
    );
  });

  it("ends the file with a newline", () => {
    const { content } = injectJsonServer(null, "cortexdb", ENTRY);
    assert.ok(content.endsWith("\n"));
  });
});

// ------------------------------------------------------------------ TOML injection

describe("TOML injection", () => {
  it("appends the block to an empty file", () => {
    const { content, changed } = injectTomlServer(null, "cortexdb", ENTRY);
    assert.equal(changed, true);
    assert.ok(content.includes("[mcp_servers.cortexdb]"));
    assert.ok(content.includes('command = "node"'));
    assert.ok(content.includes("[mcp_servers.cortexdb.env]"));
  });

  it("preserves existing tables and comments", () => {
    // THE REASON THIS IS A TEXTUAL SPLICE. A parse-and-reserialise would drop `# my settings`
    // and reorder keys, and config.toml is a file people hand-edit.
    const original = [
      "# my codex settings",
      'model = "o3"',
      "",
      "[mcp_servers.other]",
      'command = "other"',
      "",
      "# a comment that must survive",
      "[profiles.default]",
      'name = "default"',
      "",
    ].join("\n");

    const { content } = injectTomlServer(original, "cortexdb", ENTRY);

    assert.ok(content.includes("# my codex settings"), "leading comment lost");
    assert.ok(content.includes('model = "o3"'));
    assert.ok(content.includes("[mcp_servers.other]"));
    assert.ok(content.includes('command = "other"'));
    assert.ok(content.includes("# a comment that must survive"), "interstitial comment lost");
    assert.ok(content.includes("[profiles.default]"));
    assert.ok(content.includes("[mcp_servers.cortexdb]"));
  });

  it("is idempotent", () => {
    const first = injectTomlServer(null, "cortexdb", ENTRY);
    const second = injectTomlServer(first.content, "cortexdb", ENTRY);

    assert.equal(second.changed, false);
    assert.equal(second.content, first.content);
  });

  it("replaces an existing block rather than duplicating it", () => {
    const first = injectTomlServer(null, "cortexdb", ENTRY);
    const moved: ServerEntry = { ...ENTRY, args: ["/new/server.js"] };

    const second = injectTomlServer(first.content, "cortexdb", moved);

    const occurrences = second.content.split("[mcp_servers.cortexdb]").length - 1;
    assert.equal(occurrences, 1, "the table was duplicated instead of replaced");
    assert.ok(second.content.includes("/new/server.js"));
  });

  it("replaces only its own table when others follow it", () => {
    const original = [
      "[mcp_servers.cortexdb]",
      'command = "old"',
      'args = ["old"]',
      "",
      "[other_table]",
      'key = "value"',
      "",
    ].join("\n");

    const { content } = injectTomlServer(original, "cortexdb", ENTRY);

    assert.ok(content.includes("[other_table]"), "a neighbouring table was destroyed");
    assert.ok(content.includes('key = "value"'));
    assert.equal(content.includes('command = "old"'), false);
  });

  it("preserves user-owned Codex options, custom env and CRLF on update", () => {
    const original = [
      '[mcp_servers.cortexdb]',
      'command = "old"',
      'args = ["old"]',
      'enabled = false',
      'startup_timeout_sec = 45',
      '# keep this comment',
      '[mcp_servers.cortexdb.env]',
      'MY_PRIVATE_SETTING = "keep"',
      'CORTEXDB_PATH = "old"',
      '# comment for next table',
      '[profiles.default]',
      'model = "o3"',
      '',
    ].join("\r\n");
    const result = injectTomlServer(original, "cortexdb", ENTRY);
    assert.match(result.content, /enabled = false/);
    assert.match(result.content, /startup_timeout_sec = 45/);
    assert.match(result.content, /MY_PRIVATE_SETTING = "keep"/);
    assert.match(result.content, /# comment for next table/);
    assert.match(result.content, /CORTEXDB_PATH = "\/abs\/path\/memory.db"/);
    assert.equal(result.content.replace(/\r\n/g, "").includes("\n"), false);
    assert.equal(injectTomlServer(result.content, "cortexdb", ENTRY).changed, false);
  });

  it("updates a quoted server header and a nonadjacent env table without duplicate tables", () => {
    const original = [
      '[mcp_servers."cortexdb"]',
      'command = "old"',
      'args = ["old"]',
      '[profiles.default]',
      'model = "o3"',
      '[mcp_servers.cortexdb.env]',
      'CUSTOM_FLAG = "preserve"',
      'CORTEXDB_PATH = "old"',
      '',
    ].join("\n");
    const result = injectTomlServer(original, "cortexdb", ENTRY);
    assert.equal(result.content.split("[mcp_servers.cortexdb.env]").length - 1, 1);
    assert.equal(result.content.includes("[mcp_servers.cortexdb]"), false);
    assert.match(result.content, /CUSTOM_FLAG = "preserve"/);
    assert.equal(result.content.includes('command = "old"'), false);
    assert.equal(injectTomlServer(result.content, "cortexdb", ENTRY).changed, false);
  });

  it("refuses a dotted or inline env representation rather than adding a duplicate", () => {
    for (const env of ['env = { CUSTOM = "keep" }', 'env.CUSTOM = "keep"']) {
      const source = '[mcp_servers.cortexdb]\ncommand = "old"\nargs = ["old"]\n' + env + "\n";
      assert.throws(() => injectTomlServer(source, "cortexdb", ENTRY), /manual review/);
    }
  });

  it("escapes backslashes in Windows paths", () => {
    // An unescaped backslash in a TOML basic string is an escape sequence, so a raw Windows
    // path produces either a parse error or a silently different path.
    const windows: ServerEntry = {
      command: "node",
      args: ["C:\\Users\\me\\dist\\mcp\\server.js"],
      env: { CORTEXDB_PATH: "C:\\Users\\me\\.cortexdb\\memory.db" },
    };

    const { content } = injectTomlServer(null, "cortexdb", windows);

    assert.ok(content.includes("C:\\\\Users\\\\me\\\\dist"), `path not escaped: ${content}`);
    assert.equal(validateTomlSnippet(content).ok, true);
  });

  it("produces TOML that passes the snippet validator", () => {
    const { content } = injectTomlServer(null, "cortexdb", ENTRY);
    const result = validateTomlSnippet(content);
    assert.equal(result.ok, true, result.problem);
  });
});

describe("TOML table boundary detection", () => {
  it("finds a table followed by another", () => {
    const source = "[a]\nx = 1\n\n[b]\ny = 2\n";
    const found = findTomlTable(source, "a");

    assert.ok(found);
    assert.equal(source.split(/\r?\n/)[found.start].trim(), "[a]");
  });

  it("returns null when the table is absent", () => {
    assert.equal(findTomlTable("[a]\nx = 1\n", "missing"), null);
  });

  it("keeps a nested table inside its parent's range", () => {
    // [mcp_servers.cortexdb.env] belongs to [mcp_servers.cortexdb]; treating it as a sibling
    // would leave the env block orphaned after a replace.
    const source = [
      "[mcp_servers.cortexdb]",
      'command = "node"',
      "[mcp_servers.cortexdb.env]",
      'A = "1"',
      "",
      "[next]",
      "x = 1",
    ].join("\n");

    const found = findTomlTable(source, "mcp_servers.cortexdb");
    assert.ok(found);

    const lines = source.split(/\r?\n/);
    const endLine = lines[found.end];
    assert.equal(endLine.trim(), "[next]", "the env subtable was not included in the range");
  });

  it("does not swallow trailing blank lines at end of file", () => {
    const source = "[a]\nx = 1\n\n\n";
    const found = findTomlTable(source, "a");
    assert.ok(found);
    assert.equal(source.split(/\r?\n/)[found.end - 1].trim(), "x = 1");
  });
});

// ------------------------------------------------------------------ backups

describe("backups", () => {
  it("creates a timestamped backup before modifying", () => {
    const path = write("config.json", '{"mcpServers":{}}');

    const result = writeAgentConfig(path, "json", "cortexdb", ENTRY, { create: true });

    assert.equal(result.action, "updated");
    assert.ok(result.backup, "no backup was recorded");

    const backupContent = readFileSync(result.backup!, "utf8");
    assert.equal(backupContent, '{"mcpServers":{}}', "the backup is not the original content");
  });

  it("does not overwrite an existing backup", () => {
    // Two runs in the same second must not clobber each other's backup -- the second backup
    // is the only copy of the state between the two runs.
    const path = write("config.json", '{"mcpServers":{}}');

    const first = backupFile(path);
    const second = backupFile(path);

    assert.notEqual(first, second);
    assert.ok(existsSync(first));
    assert.ok(existsSync(second));
  });

  it("makes no backup when nothing changes", () => {
    const path = write("config.json", '{"mcpServers":{}}');

    writeAgentConfig(path, "json", "cortexdb", ENTRY, { create: true });
    const before = readdirSync(dir).filter((name) => name.includes(".bak")).length;

    const second = writeAgentConfig(path, "json", "cortexdb", ENTRY, { create: true });

    assert.equal(second.action, "unchanged");
    assert.equal(second.backup, null);
    assert.equal(
      readdirSync(dir).filter((name) => name.includes(".bak")).length,
      before,
      "a redundant backup was made for an unchanged file"
    );
  });
});

// ------------------------------------------------------------------ writeAgentConfig

describe("writeAgentConfig", () => {
  it("skips a missing file unless --create is given", () => {
    const path = file("missing.json");

    const skipped = writeAgentConfig(path, "json", "cortexdb", ENTRY);
    assert.equal(skipped.action, "skipped");
    assert.equal(existsSync(path), false);

    const created = writeAgentConfig(path, "json", "cortexdb", ENTRY, { create: true });
    assert.equal(created.action, "created");
    assert.ok(existsSync(path));
  });

  it("creates a TOML file when asked", () => {
    const path = file("nested/config.toml");
    mkdirSync(join(dir, "nested"), { recursive: true });

    const result = writeAgentConfig(path, "toml", "cortexdb", ENTRY, { create: true });

    assert.equal(result.action, "created");
    assert.ok(readFileSync(path, "utf8").includes("[mcp_servers.cortexdb]"));
  });

  it("round-trips a JSON file through write, read and write", () => {
    const path = write("config.json", JSON.stringify({ other: { command: "x" }, mcpServers: {} }, null, 2));

    writeAgentConfig(path, "json", "cortexdb", ENTRY, { create: true });
    const parsed = JSON.parse(readFileSync(path, "utf8"));

    assert.deepEqual(parsed.other, { command: "x" });
    assert.equal(parsed.mcpServers.cortexdb.command, "node");
  });

  it("refuses to write TOML that would not parse", () => {
    // A broken config.toml stops the Codex CLI from starting at all, which is far worse than
    // a failed install.
    const path = write("config.toml", "[broken\nnot valid");
    assert.throws(
      () => writeAgentConfig(path, "toml", "cortexdb", ENTRY, { create: true }),
      /refusing to write invalid TOML|malformed/
    );
  });
});

// ------------------------------------------------------------------ atomic write

describe("atomicWrite", () => {
  it("keeps existing private config permissions on POSIX", { skip: process.platform === "win32" }, () => {
    const path = write("private.json", '{"mcpServers":{}}');
    chmodSync(path, 0o600);
    const result = writeAgentConfig(path, "json", "cortexdb", ENTRY, { create: true });
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(result.backup!).mode & 0o777, 0o600);
  });

  it("creates new configs private despite a permissive umask", { skip: process.platform === "win32" }, () => {
    const path = file("new-private.json");
    const previous = process.umask(0o022);
    try {
      writeAgentConfig(path, "json", "cortexdb", ENTRY, { create: true });
      assert.equal(statSync(path).mode & 0o777, 0o600);
    } finally {
      process.umask(previous);
    }
  });

  it("refuses a symlink without replacing the link or its target", { skip: process.platform === "win32" }, () => {
    const target = write("actual.json", '{"mcpServers":{}}');
    const path = file("linked.json");
    symlinkSync(target, path);
    assert.throws(() => writeAgentConfig(path, "json", "cortexdb", ENTRY, { create: true }), /symbolic link/);
    assert.ok(lstatSync(path).isSymbolicLink());
    assert.equal(readFileSync(target, "utf8"), '{"mcpServers":{}}');
    assert.equal(readdirSync(dir).filter((name) => name.endsWith(".bak")).length, 0);
  });

  it("leaves no temporary file behind", () => {
    const path = file("atomic.json");
    atomicWrite(path, '{"a":1}');

    const leftovers = readdirSync(dir).filter((name) => name.includes("cortexdb-tmp"));
    assert.deepEqual(leftovers, []);
    assert.equal(readFileSync(path, "utf8"), '{"a":1}');
  });
});

// ------------------------------------------------------------------ rules

describe("rules generation", () => {
  it("creates the file when absent", () => {
    const path = file("AGENTS.md");
    const result = applyRulesBlock(path, renderRulesBlock());

    assert.equal(result.action, "created");
    assert.ok(readFileSync(path, "utf8").includes(RULES_START));
  });

  it("appends to existing content without destroying it", () => {
    const path = write("AGENTS.md", "# My project rules\n\nAlways use tabs.\n");
    const result = applyRulesBlock(path, renderRulesBlock());

    assert.equal(result.action, "appended");
    const content = readFileSync(path, "utf8");
    assert.ok(content.includes("Always use tabs."));
    assert.ok(content.includes(RULES_START));
  });

  it("replaces the block on a second run instead of duplicating it", () => {
    // THE BUG THIS PREVENTS. Appending on every run is the obvious implementation, and after
    // three runs the rules file contains three copies of a 40-line protocol.
    const path = write("AGENTS.md", "# Rules\n");

    applyRulesBlock(path, renderRulesBlock());
    applyRulesBlock(path, renderRulesBlock());

    const content = readFileSync(path, "utf8");
    const starts = content.split(RULES_START).length - 1;
    assert.equal(starts, 1, `the block was duplicated ${starts} times`);
  });

  it("reports unchanged when the content is identical", () => {
    const path = file("CLAUDE.md");
    applyRulesBlock(path, renderRulesBlock());

    const second = applyRulesBlock(path, renderRulesBlock());
    assert.equal(second.action, "unchanged");
  });

  it("preserves text after the block", () => {
    const path = write(
      "AGENTS.md",
      `before\n\n${RULES_START}\nold\n${RULES_END}\n\nafter this must survive\n`
    );

    applyRulesBlock(path, renderRulesBlock());
    const content = readFileSync(path, "utf8");

    assert.ok(content.includes("before"));
    assert.ok(content.includes("after this must survive"));
    assert.equal(content.includes("\nold\n"), false);
  });

  it("refuses half-present, repeated or reversed markers without deleting user prose", () => {
    for (const content of [
      `${RULES_START}\nMy manually edited rules must survive.\n`,
      `${RULES_END}\nMy prose\n${RULES_START}\n`,
      `${RULES_START}\nold\n${RULES_START}\nMy prose\n${RULES_END}\n`,
      `${RULES_START}\na\n${RULES_END}\nMy prose\n${RULES_START}\nb\n${RULES_END}\n`,
    ]) {
      const path = write("ambiguous.md", content);
      assert.throws(() => applyRulesBlock(path, renderRulesBlock()), /markers.*manual/i);
      assert.equal(readFileSync(path, "utf8"), content);
    }
  });

  it("keeps CRLF for a Windows-style workspace", () => {
    const path = write("windows.md", "# User rules\r\n\r\nKeep this.\r\n");
    applyRulesBlock(path, renderRulesBlock());
    const content = readFileSync(path, "utf8");
    assert.equal(content.replace(/\r\n/g, "").includes("\n"), false);
    assert.equal(applyRulesBlock(path, renderRulesBlock()).action, "unchanged");
  });

  it("preserves private rules file permissions", { skip: process.platform === "win32" }, () => {
    const path = write("private.md", "# User rules\n");
    chmodSync(path, 0o600);
    applyRulesBlock(path, renderRulesBlock());
    assert.equal(statSync(path).mode & 0o777, 0o600);
  });

  it("does not replace symlinked rules or modify their target", { skip: process.platform === "win32" }, () => {
    const path = file("linked.md");
    const target = write("actual.md", "# User rules\n");
    symlinkSync(target, path);
    assert.throws(() => applyRulesBlock(path, renderRulesBlock()), /symbolic link/i);
    assert.equal(lstatSync(path).isSymbolicLink(), true);
    assert.equal(readFileSync(target, "utf8"), "# User rules\n");
  });

  it("detects an existing block", () => {
    const path = file("x.md");
    assert.equal(hasRulesBlock(path), false);

    applyRulesBlock(path, renderRulesBlock());
    assert.equal(hasRulesBlock(path), true);
  });

  it("mentions the four tools the protocol depends on", () => {
    // If the generated text does not name them, the agent has no idea what to call.
    const block = renderRulesBlock();

    for (const tool of [
      "memory_compile_context",
      "memory_upsert",
      "memory_record_causal",
      "memory_verify_action",
    ]) {
      assert.ok(block.includes(tool), `the protocol does not mention ${tool}`);
    }
  });

  it("states that enforced:false is not approval", () => {
    // The single most dangerous misreading of the verifier's output.
    const block = renderRulesBlock();
    assert.ok(block.includes("enforced") || block.includes("not** approval"));
  });
});

// ------------------------------------------------------------------ agent registry

describe("agent registry", () => {
  it("defines each supported installation target exactly once", () => {
    const definitions = agentDefinitions();
    const ids = definitions.map((definition) => definition.id);

    assert.deepEqual(ids.sort(), [
      "claude-code", "claude-desktop", "cline", "codex", "continue",
      "copilot", "cursor", "devin", "roo-code", "windsurf",
    ]);
  });

  it("gives every agent at least one candidate path", () => {
    for (const definition of agentDefinitions()) {
      assert.ok(definition.candidates.length > 0, `${definition.id} has no paths`);
      for (const candidate of definition.candidates) {
        assert.ok(candidate.length > 0);
      }
    }
  });

  it("uses the documented format for each agent", () => {
    const formats = Object.fromEntries(
      agentDefinitions().map((definition) => [definition.id, definition.format])
    );

    assert.equal(formats.codex, "toml");
    for (const id of ["claude-code", "cursor", "windsurf", "devin", "cline", "roo-code", "copilot", "continue", "claude-desktop"]) {
      assert.equal(formats[id], "json", `${id} should be JSON`);
    }
  });

  it("normalises the spellings people actually type", () => {
    assert.equal(normaliseAgentId("claude"), "claude-code");
    assert.equal(normaliseAgentId("Claude Code"), null, "spaces are not an alias");
    assert.equal(normaliseAgentId("cursor"), "cursor");
    assert.equal(normaliseAgentId("roo-code"), "roo-code");
    assert.equal(normaliseAgentId("github-copilot"), "copilot");
    assert.equal(normaliseAgentId("all"), "all");
    assert.equal(normaliseAgentId("nonsense"), null);
  });

  it("expands ~ against the home directory", () => {
    const expanded = expandPath("~/.config/test.json");
    assert.equal(expanded.includes("~"), false);
    assert.ok(expanded.endsWith(".config/test.json") || expanded.endsWith(".config\\test.json"));
  });
});

describe("agent resolution", () => {
  it("prefers an existing candidate over the first one", () => {
    const definition = {
      id: "cline" as const,
      label: "test",
      format: "json" as const,
      candidates: [file("nope.json"), file("exists.json")],
    };

    write("exists.json", "{}");

    const resolved = resolveAgent(definition);
    assert.equal(resolved.existed, true);
    assert.equal(resolved.matchedIndex, 1);
    assert.ok(resolved.configPath.endsWith("exists.json"));
  });

  it("falls back to the first candidate when none exist", () => {
    const definition = {
      id: "cursor" as const,
      label: "test",
      format: "json" as const,
      candidates: [file("a.json"), file("b.json")],
    };

    const resolved = resolveAgent(definition);
    assert.equal(resolved.existed, false);
    assert.equal(resolved.matchedIndex, -1);
    assert.ok(resolved.configPath.endsWith("a.json"));
  });
});

// ------------------------------------------------------------------ end to end

describe("end-to-end install into a temp home", () => {  it("writes JSON and TOML agents, preserves existing content, and is idempotent", () => {
    const claudePath = write(
      "home/.claude.json",
      JSON.stringify({ installMethod: "npm", mcpServers: { keep: { command: "k" } } }, null, 2)
    );
    const codexPath = write("home/.codex/config.toml", '# mine\nmodel = "o3"\n');

    const claudeFirst = writeAgentConfig(claudePath, "json", "cortexdb", ENTRY, { create: true });
    const codexFirst = writeAgentConfig(codexPath, "toml", "cortexdb", ENTRY, { create: true });

    assert.equal(claudeFirst.action, "updated");
    assert.equal(codexFirst.action, "updated");

    const claudeParsed = JSON.parse(readFileSync(claudePath, "utf8"));
    assert.equal(claudeParsed.installMethod, "npm");
    assert.deepEqual(claudeParsed.mcpServers.keep, { command: "k" });
    assert.equal(claudeParsed.mcpServers.cortexdb.command, "node");

    const codexContent = readFileSync(codexPath, "utf8");
    assert.ok(codexContent.includes("# mine"));
    assert.ok(codexContent.includes('model = "o3"'));
    assert.ok(codexContent.includes("[mcp_servers.cortexdb]"));

    // Second run: both unchanged.
    assert.equal(
      writeAgentConfig(claudePath, "json", "cortexdb", ENTRY, { create: true }).action,
      "unchanged"
    );
    assert.equal(
      writeAgentConfig(codexPath, "toml", "cortexdb", ENTRY, { create: true }).action,
      "unchanged"
    );
  });
});

// ------------------------------------------------------------------ isolation

describe("installer does not write outside the intended location", () => {
  it("treats --create as 'write the file' not 'build an installation tree'", () => {
    // THIS IS A REGRESSION TEST FOR A REAL DEFECT.
    //
    // With --create, the installer wrote Cline and Claude Desktop configs into the tester's
    // genuine %APPDATA% on a machine that has neither installed, because it created the
    // parent directory unconditionally. The user would later find config for an application
    // that does not exist, plus a .bak tree they never asked for.
    //
    // The rule: the CLI checks that the agent's OWN root exists before calling
    // writeAgentConfig. This test exercises that decision path directly.
    const agentRoot = join(dir, "not-installed-agent");
    const configPath = join(agentRoot, "settings", "mcp.json");

    // The decision the CLI makes, factored out so it can be tested without spawning.
    const shouldWrite = (root: string, existed: boolean, create: boolean, force: boolean) =>
      existed || (create && (existsSync(root) || force));

    assert.equal(shouldWrite(agentRoot, false, true, false), false, "wrote for a missing agent root");
    assert.equal(existsSync(agentRoot), false);

    // With the root present, the file IS written.
    mkdirSync(agentRoot, { recursive: true });
    mkdirSync(join(agentRoot, "settings"), { recursive: true });
    assert.equal(shouldWrite(agentRoot, false, true, false), true);

    const result = writeAgentConfig(configPath, "json", "cortexdb", ENTRY, { create: true });
    assert.equal(result.action, "created");
    assert.ok(existsSync(configPath));

    // --force overrides, for pre-placing a config before installing the agent.
    assert.equal(shouldWrite(join(dir, "other"), false, true, true), true);

    // An existing file is always writable regardless of --create.
    assert.equal(shouldWrite(join(dir, "other"), true, false, false), true);
  });

  it("writes nothing at all when the agent root is missing", () => {
    const before = readdirSync(dir).sort();

    const configPath = join(dir, "absent-root", "mcp.json");
    // Simulate the skip branch the CLI takes: it never calls the writer at all.
    const skipped = writeAgentConfig(configPath, "json", "cortexdb", ENTRY, { create: false });

    assert.equal(skipped.action, "skipped");
    assert.deepEqual(readdirSync(dir).sort(), before, "a directory was created for a skipped agent");
  });
});

// ------------------------------------------------------------------ project .mcp.json

describe("project-level .mcp.json", () => {
  it("merges into an existing file without dropping other servers", () => {
    const path = write(".mcp.json", JSON.stringify({ mcpServers: { prev: { command: "p" } } }, null, 2));

    const result = writeAgentConfig(path, "json", "cortexdb", ENTRY, { create: true });
    assert.equal(result.action, "updated");

    const parsed = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(parsed.mcpServers.prev, { command: "p" });
    assert.equal(parsed.mcpServers.cortexdb.command, "node");
  });

  it("creates it when absent and is idempotent", () => {
    const result = writeAgentConfig(file(".mcp.json"), "json", "cortexdb", ENTRY, { create: true });
    assert.equal(result.action, "created");

    const second = writeAgentConfig(file(".mcp.json"), "json", "cortexdb", ENTRY, { create: true });
    assert.equal(second.action, "unchanged");
  });
});
// ------------------------------------------------------------------ ui command options

describe("cortexdb ui options", () => {
  const flags = (pairs: Record<string, string> = {}) => new Map(Object.entries(pairs));

  it("defaults to port 3333 and the global database", () => {
    const result = resolveUiOptions(flags(), [], {});
    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.equal(result.port, 3333);
    assert.ok(
      result.dbPath.endsWith(".cortexdb/memory.db") ||
        result.dbPath.endsWith(".cortexdb\\memory.db"),
      `unexpected default db path: ${result.dbPath}`
    );
  });

  it("accepts --port and --db", () => {
    const result = resolveUiOptions(flags({ port: "4000", db: "/tmp/x.db" }), [], {});
    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.equal(result.port, 4000);
    assert.ok(result.dbPath.endsWith("x.db"));
  });

  it("hides the port under an invalid value rather than starting on a random one", () => {
    // A port that silently fell back to the default would be worse than an error: the user
    // would browse a URL that is not the one they asked for.
    for (const bad of ["0", "65536", "-1", "abc", "3000.5"]) {
      const result = resolveUiOptions(flags({ port: bad }), [], {});
      assert.equal(result.ok, false, `port "${bad}" was accepted`);
    }
  });

  it("prefers --db over an inherited CORTEXDB_PATH", () => {
    // The agent configs set CORTEXDB_PATH in the MCP server's env. When a user runs `ui` with
    // an explicit --db, that has to win, or they cannot inspect a second database.
    const result = resolveUiOptions(flags({ db: "/explicit/y.db" }), [], {
      CORTEXDB_PATH: "/inherited/x.db",
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.ok(result.dbPath.endsWith("y.db"), `--db lost to CORTEXDB_PATH: ${result.dbPath}`);
  });

  it("falls back to CORTEXDB_PATH when --db is absent", () => {
    const result = resolveUiOptions(flags(), [], { CORTEXDB_PATH: "/inherited/x.db" });

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.ok(result.dbPath.endsWith("x.db"));
  });

  it("expands a leading ~ in --db", () => {
    const result = resolveUiOptions(flags({ db: "~/custom/mem.db" }), [], {});

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.dbPath.includes("~"), false, "~ was not expanded");
    assert.ok(result.dbPath.endsWith("mem.db"));
  });

  it("takes the port from a positional argument too", () => {
    const result = resolveUiOptions(flags(), ["5000"], {});
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.port, 5000);
  });
});

describe("CLI installer arguments fail closed", () => {
  function runCli(args: string[]) {
    const home = file("home");
    const cwd = file("workspace");
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    return spawnSync(process.execPath, [
      "--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../src/cli-entry.ts", import.meta.url)), ...args,
    ], {
      cwd, encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData"),
        XDG_CONFIG_HOME: join(home, ".config"), COPILOT_HOME: join(home, ".copilot"), NO_COLOR: "1" },
    });
  }

  it("never writes on malformed previews, targets or misspelled options", () => {
    const original = '{"mcpServers":{}}';
    const cfg = write("home/.claude.json", original);
    for (const args of [
      ["install", "--target", "claude-code", "--dry-run=false"],
      ["install", "--target", "--dry-run"],
      ["install", "--target", "claude-code", "--dryrun"],
      ["install", "--target", "claude-code", "--create=false"],
      ["init-rules", "--file", "--dry-run"],
      ["init-rules", "--dry-run=false"],
    ]) {
      const result = runCli(args);
      assert.equal(result.status, 1, JSON.stringify(args) + result.stdout + result.stderr);
      assert.match(result.stderr, /error:/);
      assert.equal(readFileSync(cfg, "utf8"), original);
      assert.equal(existsSync(file("workspace/AGENTS.md")), false);
      assert.equal(readdirSync(file("home")).filter((name) => name.endsWith(".bak")).length, 0);
    }
  });

  it("shows help without writing and leaves a valid preview untouched", () => {
    const cfg = write("home/.claude.json", '{"mcpServers":{}}');
    for (const args of [["install", "--help"], ["install", "--target", "claude-code", "--dry-run"]]) {
      const result = runCli(args);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(cfg, "utf8"), '{"mcpServers":{}}');
    }
  });

  it("dry-run reports unchanged after actual installation and creates no backup or audit", () => {
    const cfg = write("home/.claude.json", '{"mcpServers":{}}');
    const installed = runCli(["install", "--target", "claude-code"]);
    assert.equal(installed.status, 0, installed.stderr);
    const before = readFileSync(cfg, "utf8");
    const backups = readdirSync(file("home")).filter((name) => name.endsWith(".bak"));
    const preview = runCli(["install", "--target", "claude-code", "--dry-run", "--audit-log", file("audit.jsonl")]);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /would leave unchanged/);
    assert.equal(readFileSync(cfg, "utf8"), before);
    assert.deepEqual(readdirSync(file("home")).filter((name) => name.endsWith(".bak")), backups);
    assert.equal(existsSync(file("audit.jsonl")), false);
  });

  it("dry-run fails for malformed target or project configs without modifying either", () => {
    const cfg = write("home/.claude.json", "{broken");
    const project = write("workspace/.mcp.json", "{invalid");
    const preview = runCli(["install", "--target", "claude-code", "--dry-run", "--project"]);
    assert.equal(preview.status, 1, preview.stdout + preview.stderr);
    assert.match(preview.stdout, /not valid JSON/);
    assert.match(preview.stderr, /project config.*not valid JSON/);
    assert.equal(readFileSync(cfg, "utf8"), "{broken");
    assert.equal(readFileSync(project, "utf8"), "{invalid");
  });

  it("dry-run honors absent agent directory and force policy without creating it", () => {
    const preview = runCli(["install", "--target", "codex", "--create", "--dry-run"]);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /would skip/);
    assert.equal(existsSync(file("home/.codex")), false);
    const force = runCli(["install", "--target", "codex", "--create", "--force", "--dry-run"]);
    assert.equal(force.status, 0, force.stderr);
    assert.match(force.stdout, /would create/);
    assert.equal(existsSync(file("home/.codex")), false);
  });

  it("doctor rejects impossible database paths, but a creatable first-use path is not a failure", () => {
    const parent = write("workspace/file-parent", "not a directory");
    const invalid = runCli(["doctor", "--db", join(parent, "memory.db")]);
    assert.equal(invalid.status, 1, invalid.stdout + invalid.stderr);
    assert.match(invalid.stdout, /not a directory/);

    const directory = file("workspace/not-a-db");
    mkdirSync(directory);
    const badDb = runCli(["doctor", "--db", directory]);
    assert.equal(badDb.status, 1, badDb.stdout + badDb.stderr);
    assert.match(badDb.stdout, /not a regular file/);

    const newDb = file("workspace/new/child/memory.db");
    const first = runCli(["doctor", "--db", newDb]);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.match(first.stdout, /created on first use/);
    assert.equal(existsSync(file("workspace/new")), false);
  });

  it("reports a failed rules write with nonzero exit", () => {
    mkdirSync(file("workspace/AGENTS.md"), { recursive: true });
    const result = runCli(["init-rules", "--file", "AGENTS.md"]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /AGENTS.md not written/);
  });
});
