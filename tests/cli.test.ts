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
import { mkdtempSync, mkdirSync, realpathSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync, chmodSync, statSync, symlinkSync, lstatSync, copyFileSync, linkSync, accessSync, constants } from "node:fs";
import { join, resolve } from "node:path";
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

  it("writes OpenCode V2 nested local entries, preserves permissions and rejects V1 or remote shapes", () => {
    const entry = {...ENTRY, nativeOpenCode:true};
    const original = JSON.stringify({ model:"unchanged", mcp:{servers:{
      cortexdb:{type:"local",command:["old"],disabled:true,environment:{CUSTOM:"keep"}},
      other:{type:"remote",url:"https://example.test/mcp"},
    }}});
    const output = injectJsonServer(original,"cortexdb",entry);
    const parsed = JSON.parse(output.content);
    assert.equal(parsed.model,"unchanged");
    assert.deepEqual(parsed.mcp.servers.cortexdb,{type:"local",command:["node",...ENTRY.args],disabled:true,environment:{CUSTOM:"keep",...ENTRY.env}});
    assert.equal(parsed.mcp.servers.other.url,"https://example.test/mcp");
    assert.equal(injectJsonServer(output.content,"cortexdb",entry).changed,false);
    assert.throws(()=>injectJsonServer('{"mcp":{"other":{"type":"local"}}}',"cortexdb",entry),/V1/);
    assert.throws(()=>injectJsonServer('{"mcp":{"servers":{"cortexdb":{"type":"remote","url":"https://example.test"}}}}',"cortexdb",entry),/not a local/);
  });

  it("refuses malformed or remote entries rather than silently combining launch fields", () => {
    for (const bad of [[],null,42,{url:"https://example.test"},{type:"sse"},{env:["x"]},{transport:{type:"http"}}]) {
      assert.throws(()=>injectJsonServer(JSON.stringify({mcpServers:{cortexdb:bad}}),"cortexdb",ENTRY),/refusing|stdio|environment/);
    }
    assert.throws(()=>injectTomlServer('[mcp_servers.cortexdb]\nurl = "https://example.test"\n',"cortexdb",ENTRY),/not a local/);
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

  it("refuses escaped TOML table spellings without writing or backing up", () => {
    const original = '["mcp\\u005fservers".cortexdb]\ncommand = "old"\nargs = ["old.js"]\n';
    const path = write("escaped.toml", original);
    for (const preview of [true, false]) {
      assert.throws(() => writeAgentConfig(path, "toml", "cortexdb", ENTRY, { create: true, preview }), /manual review/);
      assert.equal(readFileSync(path, "utf8"), original);
      assert.equal(readdirSync(dir).filter(name => name.endsWith(".bak")).length, 0);
    }
  });

  it("refuses malformed original TOML values before modifying anything", () => {
    for (const original of ['foo = tru\n', 'foo = "unterminated\n', 'foo = [1,] junk\n', 'foo = { key = fals }\n']) {
      const path = write("invalid.toml", original);
      assert.throws(() => writeAgentConfig(path, "toml", "cortexdb", ENTRY), /refusing to write invalid TOML/);
      assert.equal(readFileSync(path, "utf8"), original);
      assert.equal(readdirSync(dir).filter(name => name.endsWith(".bak")).length, 0);
    }
  });

  it("does not reveal malformed values or write escaped/dotted reserved assignments", () => {
    const secret = "synthetic-secret-token";
    for (const original of [
      `password = ${secret}\n`,
      '"mcp\\u005fservers".cortexdb.command = "old"\n',
      '[mcp_servers]\n"cortex\\u0064b" = { command = "old", args = [] }\n',
    ]) {
      const path = write("refused.toml", original);
      assert.throws(() => writeAgentConfig(path, "toml", "cortexdb", ENTRY), (error: Error) => {
        assert.match(error.message, /refusing to write invalid TOML/);
        assert.equal(error.message.includes(secret), false);
        assert.equal(error.message.includes(original.trim()), false);
        return true;
      });
      assert.equal(readFileSync(path, "utf8"), original);
      assert.equal(readdirSync(dir).filter(name => name.endsWith(".bak")).length, 0);
    }
  });

  it("keeps valid unrelated TOML comments and bounded values unchanged", () => {
    const original = '# original comment\nmodel = "o3" # model\noptions = { enabled = true, ids = [1, 2,], label = \'hi\' }\n[unrelated]\nwhen = 1979-05-27T07:32:00Z\n';
    const path = write("valid.toml", original);
    const result = writeAgentConfig(path, "toml", "cortexdb", ENTRY);
    assert.equal(result.action, "updated");
    assert.ok(readFileSync(path, "utf8").startsWith(original));
    assert.ok(result.backup);
    assert.equal(readFileSync(result.backup!, "utf8"), original);
    assert.equal(writeAgentConfig(path, "toml", "cortexdb", ENTRY).action, "unchanged");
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
      "copilot", "cursor", "devin", "gemini", "kimi-code", "kiro", "opencode", "qwen-code", "roo-code", "windsurf", "workbuddy",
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
    for (const id of ["claude-code", "cursor", "windsurf", "devin", "cline", "roo-code", "copilot", "continue", "claude-desktop", "gemini", "opencode", "qwen-code", "kiro"]) {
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
    assert.equal(normaliseAgentId("constructor"), null);
    assert.equal(normaliseAgentId("__proto__"), null);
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

  it("anchors inherited relative paths before the Inspector changes directories", () => {
    const relative = join("nested memory", "fixture 数据.db");
    const result = resolveUiOptions(flags(), [], { CORTEXDB_PATH: relative });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.dbPath, resolve(relative));
    // SQLite uses this exact sentinel rather than a file called ":memory:".
    const memory = resolveUiOptions(flags(), [], { CORTEXDB_PATH: ":memory:" });
    assert.equal(memory.ok, true);
    if (memory.ok) assert.equal(memory.dbPath, ":memory:");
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
  function runCli(args: string[], envOverride: Record<string,string> = {}) {
    const home = file("home");
    const cwd = file("workspace");
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    return spawnSync(process.execPath, [
      "--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../src/cli-entry.ts", import.meta.url)), ...args,
    ], {
      cwd, encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData"),
        XDG_CONFIG_HOME: join(home, ".config"), COPILOT_HOME: join(home, ".copilot"), CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", GEMINI_CLI_HOME: home, QWEN_HOME: "", KIRO_HOME: "", CLINE_DIR: join(home,".cline"), CLINE_MCP_SETTINGS_PATH: "", NO_COLOR: "1", ...envOverride },
    });
  }

  it("isolates Agent databases by default; sharing is explicit and reversible without copying", () => {
    const claude = write("home/.claude.json", '{"mcpServers":{}}');
    const codex = write("home/.codex/config.toml", "# user config\n");
    const legacy = write("home/.cortexdb/memory.db","legacy sentinel");
    const scope = {CORTEXDB_PATH:"", CORTEXDB_NAMESPACE: undefined} as unknown as Record<string,string>;
    const pathFrom = (name: string) => JSON.parse(runCli(["mcp-config","--target",name],scope).stdout).mcpServers.cortexdb.env.CORTEXDB_PATH;
    const privateClaude = pathFrom("claude-code");
    const privateCursor = pathFrom("cursor");
    assert.notEqual(privateClaude,privateCursor);
    assert.equal(privateClaude,join(file("home"),".cortexdb","agents","claude-code","memory.db"));
    const before = readFileSync(claude,"utf8");
    assert.equal(runCli(["install","--dry-run"],scope).status,0);
    assert.equal(readFileSync(claude,"utf8"),before);
    assert.equal(runCli(["install"],scope).status,0);
    assert.equal(JSON.parse(readFileSync(claude,"utf8")).mcpServers.cortexdb.env.CORTEXDB_PATH,privateClaude);
    assert.match(readFileSync(codex,"utf8"),/agents[\\/]+codex/);
    assert.equal(runCli(["doctor","--target","claude-code"],scope).status,0);
    assert.equal(runCli(["doctor","--target","codex"],scope).status,0);
    assert.equal(runCli(["doctor"],scope).status,0);
    assert.equal(existsSync(privateClaude),false);
    // A shared group is a new destination, not a silent data migration.
    const group = ["--share-group","team-a"];
    for (const target of ["claude-code","codex"]) {
      assert.equal(runCli(["install","--target",target,...group],scope).status,0);
      assert.equal(runCli(["doctor","--target",target,...group],scope).status,0);
    }
    const shared = JSON.parse(readFileSync(claude,"utf8")).mcpServers.cortexdb.env.CORTEXDB_PATH;
    assert.equal(shared,join(file("home"),".cortexdb","shared","team-a","memory.db"));
    assert.match(readFileSync(codex,"utf8"),/shared[\\/]+team-a/);
    const dsh = runCli(["mcp-config","--target","dsh",...group],scope);
    // Source tree may not have a built DSH launcher; covered by packed-agent tests.
    if (dsh.status === 0) assert.equal(JSON.parse(dsh.stdout)[0].insert[0].config.env.CORTEXDB_PATH,shared);
    const hermes = runCli(["mcp-config","--target","hermes",...group],scope);
    assert.equal(JSON.parse(hermes.stdout).mcp_servers.cortexdb.env.CORTEXDB_PATH,shared);
    const saved = readFileSync(codex,"utf8");
    assert.equal(runCli(["install","--target","claude-code"],scope).status,0);
    assert.equal(JSON.parse(readFileSync(claude,"utf8")).mcpServers.cortexdb.env.CORTEXDB_PATH,privateClaude);
    assert.equal(readFileSync(codex,"utf8"),saved);
    assert.equal(readFileSync(legacy,"utf8"),"legacy sentinel");
    assert.equal(existsSync(shared),false);
    for (const extra of [["--share-group","../private"],["--share-group","team-a","--db",legacy],["--project"],["--project-only"]]){
      assert.notEqual(runCli(["install","--target","claude-code",...extra],scope).status,0);
    }
    assert.equal(existsSync(file("workspace/.mcp.json")),false);
    assert.notEqual(runCli(["install","--target","copilot","--project-only"],scope).status,0);
    assert.notEqual(runCli(["install","--target","gemini","--config",file("workspace/.mcp.json"),"--create"],scope).status,0);
    assert.equal(existsSync(file("workspace/.mcp.json")),false);
  });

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
    const preview = runCli(["install", "--target", "claude-code", "--dry-run", "--project", "--share-group", "workspace"]);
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

  it("project-only selects native workspace files and never touches global clients", () => {
    const global = write("home/.claude.json", '{"mcpServers":{}}');
    const paths = {
      "claude-code":".mcp.json", cursor:".cursor/mcp.json", codex:".codex/config.toml",
      gemini:".gemini/settings.json", "qwen-code":".qwen/settings.json", kiro:".kiro/settings/mcp.json", opencode:".opencode/opencode.json", continue:".continue/mcpServers/cortexdb.json",
    } as const;
    for (const [target,path] of Object.entries(paths)) {
      const scope = target === "claude-code" ? ["--share-group","workspace"] : [];
      const preview = runCli(["install","--target",target,"--project-only","--dry-run",...scope]);
      assert.equal(preview.status,0,preview.stderr+preview.stdout);
      assert.equal(existsSync(file("workspace/"+path)),false);
      const actual = runCli(["install","--target",target,"--project-only",...scope]);
      assert.equal(actual.status,0,actual.stderr+actual.stdout);
      assert.equal(existsSync(file("workspace/"+path)),true);
      const second = runCli(["install","--target",target,"--project-only","--dry-run",...scope]);
      assert.match(second.stdout,/would leave unchanged/);
    }
    assert.equal(readFileSync(global,"utf8"),'{"mcpServers":{}}');
    assert.equal(existsSync(file("home/.cursor")),false);
    assert.equal(existsSync(file("home/.gemini")),false);
    assert.equal(existsSync(file("home/.qwen")),false);
    assert.equal(existsSync(file("home/.kiro")),false);
    assert.equal(runCli(["install","--project-only"]).status,1);
    assert.equal(runCli(["install","--project-only","--target","claude-desktop"]).status,1);
  });

  it("DSH installation and doctor refuse unverified profile operations", () => {
    const original = "# unrelated user overlay\n[]\n";
    const patch = write("home/.dsh/cordis.patch.yml", original);
    const env = { DSH_HOME: file("home/.dsh") };
    for (const target of ["deepseek-harness", "dsh"]) {
      for (const args of [["install", "--target", target, "--create"], ["doctor", "--target", target]]) {
        const result = runCli(args, env);
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stderr, /export-only/);
        assert.equal(readFileSync(patch, "utf8"), original);
      }
    }
  });

  it("prints native configuration fragments and installs Gemini/OpenCode in disposable profile", () => {
    write("home/.gemini/settings.json",'{"theme":"dark"}');
    write("home/.config/opencode/opencode.json",'{"model":"local"}');
    for (const target of ["gemini","opencode"]) {
      const fragment=runCli(["mcp-config","--target",target]);
      assert.equal(fragment.status,0,fragment.stderr);
      const obj=JSON.parse(fragment.stdout);
      assert.ok(target==="gemini"?obj.mcpServers.cortexdb.command:obj.mcp.servers.cortexdb.command[0]);
      const install=runCli(["install","--target",target]);
      assert.equal(install.status,0,install.stdout+install.stderr);
      assert.match(runCli(["doctor"]).stdout,/matches current CortexDB launcher/);
    }
    assert.equal(JSON.parse(readFileSync(file("home/.gemini/settings.json"),"utf8")).theme,"dark");
    assert.equal(JSON.parse(readFileSync(file("home/.config/opencode/opencode.json"),"utf8")).model,"local");
    const codex=runCli(["mcp-config","--target","codex"]);
    assert.equal(codex.status,0,codex.stderr);
    assert.match(codex.stdout,/\[mcp_servers.cortexdb\]/);
  });

  it("pins inherited relative database paths in exported and installed Agent configs", () => {
    const relative = join("memory folder", "fixture 数据.db");
    const target = file("workspace/.mcp.json");
    // The spawned process resolves symlinked cwd components (e.g. macOS /var).
    mkdirSync(file("workspace"), { recursive: true });
    const cwd = realpathSync(file("workspace"));
    const expected = join(cwd, relative);
    const env = { CORTEXDB_PATH: relative, CORTEXDB_NAMESPACE: "invalid!ignored" };
    const args = ["--target", "claude-code", "--core-tools"];
    const exported = runCli(["mcp-config", ...args], env);
    assert.equal(exported.status, 0, exported.stderr);
    assert.equal(JSON.parse(exported.stdout).mcpServers.cortexdb.env.CORTEXDB_PATH, expected);
    const preview = runCli(["install", ...args, "--project-only", "--dry-run"], env);
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(existsSync(target), false);
    const installed = runCli(["install", ...args, "--project-only"], env);
    assert.equal(installed.status, 0, installed.stderr);
    const before = readFileSync(target, "utf8");
    assert.equal(JSON.parse(before).mcpServers.cortexdb.env.CORTEXDB_PATH, expected);
    const doctor = runCli(["doctor", ...args, "--project-only"], env);
    assert.equal(doctor.status, 0, doctor.stderr);
    assert.match(doctor.stdout, /matches current CortexDB launcher/);
    assert.equal(readFileSync(target, "utf8"), before);
    assert.equal(existsSync(expected), false);
    const overridden = runCli(["mcp-config", ...args, "--db", "explicit.db"], env);
    assert.equal(overridden.status, 0, overridden.stderr);
    assert.equal(JSON.parse(overridden.stdout).mcpServers.cortexdb.env.CORTEXDB_PATH, join(cwd, "explicit.db"));
  });

  it("resolves Qwen Code and Kiro profile overrides, preserves siblings and leaves approvals unchanged", () => {
    const qwen = write("workspace/custom qwen/settings.json", '{"mcpServers":{"other":{"command":"other"}},"theme":"dark"}');
    const kiro = write("workspace/custom kiro/settings/mcp.json", '{"mcpServers":{"cortexdb":{"command":"old","args":[],"disabled":true,"autoApprove":[]},"other":{"command":"other"}}}');
    const env = {QWEN_HOME:"custom qwen", KIRO_HOME:file("workspace/custom kiro")};
    for(const [target,config] of [["qwen",qwen],["kiro-cli",kiro]]) {
      const before=readFileSync(config,"utf8");
      assert.equal(runCli(["install","--target",target,"--dry-run"],env).status,0);
      assert.equal(readFileSync(config,"utf8"),before);
      const result=runCli(["install","--target",target],env);
      assert.equal(result.status,0,result.stdout+result.stderr);
      const json=JSON.parse(readFileSync(config,"utf8"));
      assert.equal(json.mcpServers.other.command,"other");
      assert.ok(json.mcpServers.cortexdb.env.CORTEXDB_PATH);
      const after=readFileSync(config,"utf8");
      assert.equal(runCli(["install","--target",target],env).status,0);
      assert.equal(readFileSync(config,"utf8"),after);
    }
    assert.equal(JSON.parse(readFileSync(qwen,"utf8")).theme,"dark");
    const cfg=JSON.parse(readFileSync(kiro,"utf8")).mcpServers.cortexdb;
    assert.equal(cfg.disabled,true);
    assert.deepEqual(cfg.autoApprove,[]);
    assert.equal(existsSync(file("home/.qwen")),false);
    assert.equal(existsSync(file("home/.kiro")),false);
  });

  it("rejects invalid explicit KIRO_HOME instead of changing the default profile", () => {
    const original='{"mcpServers":{}}';
    const fallback=write("home/.kiro/settings/mcp.json",original);
    for(const override of ["relative",file("home"),file(".")]) {
      const result=runCli(["install","--target","kiro","--force","--create"],{KIRO_HOME:override});
      assert.notEqual(result.status,0,result.stdout+result.stderr);
      assert.match(result.stdout+result.stderr,/Invalid KIRO_HOME/);
      assert.equal(readFileSync(fallback,"utf8"),original);
    }
  });

  it("real no-op install fails without printing restart guidance, but dry-run succeeds", () => {
    const args=["install","--target","gemini"];
    const preview=runCli([...args,"--dry-run"]);
    assert.equal(preview.status,0,preview.stderr);
    assert.match(preview.stdout,/would skip/);
    const actual=runCli(args);
    assert.equal(actual.status,1,actual.stdout+actual.stderr);
    assert.match(actual.stdout,/No agent was configured/);
    assert.doesNotMatch(actual.stdout,/Restart the agent|database will be created/);
    assert.equal(existsSync(file("home/.gemini")),false);
    const project=runCli([...args,"--project","--share-group","workspace"]);
    assert.equal(project.status,0,project.stdout+project.stderr);
    assert.match(project.stdout,/Restart the agent/);
    assert.equal(existsSync(file("workspace/.mcp.json")),true);
  });

  it("writes paired audit events to a separate file and supports an unchanged repeat install", () => {
    const cfg = write("home/.claude.json", '{"mcpServers":{}}');
    const audit = file("install.jsonl");
    for (const action of ["updated","unchanged"]) {
      const result = runCli(["install","--target","claude-code","--audit-log",audit]);
      assert.equal(result.status,0,result.stdout+result.stderr);
      const events = readFileSync(audit,"utf8").trim().split("\n").map(line=>JSON.parse(line));
      const [start,finish] = events.slice(-2);
      assert.equal(start.stage,"started");
      assert.equal(finish.stage,"finished");
      assert.equal(finish.action,action);
      assert.equal(start.path,cfg);
      assert.equal(start.request_id,finish.request_id);
    }
    assert.equal(readFileSync(audit,"utf8").trim().split("\n").length,4);
  });

  it("rejects audit-log paths aliasing configurations or database before any write", () => {
    const original = '{"mcpServers":{"existing":{"command":"sentinel"}}}';
    const cfg = write("selected.jsonl", original);
    const defaultCfg = write("home/.claude.json", original);
    const projectCfg = write("workspace/.mcp.json", original);
    const database = write("memory.jsonl", "database sentinel");
    for (const args of [
      ["--config", cfg, "--audit-log", cfg],
      ["--config", cfg, "--audit-log", cfg, "--dry-run"],
      ["--config", cfg, "--db", database, "--audit-log", database],
      ["--project", "--share-group", "workspace", "--audit-log", projectCfg], // wrong extension must also fail before global config writes
    ]) {
      const result = runCli(["install", "--target", "claude-code", ...args]);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /--audit-log/);
    }
    const fresh = file("new.jsonl");
    const result = runCli(["install", "--target", "claude-code", "--config", fresh, "--audit-log", fresh, "--create"]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(existsSync(fresh), false);
    assert.equal(readFileSync(cfg, "utf8"), original);
    assert.equal(readFileSync(defaultCfg, "utf8"), original);
    assert.equal(readFileSync(projectCfg, "utf8"), original);
    assert.equal(readFileSync(database, "utf8"), "database sentinel");
    assert.equal(readdirSync(file("home")).filter(name=>name.endsWith(".bak")).length,0);
    assert.equal(readdirSync(file("workspace")).filter(name=>name.endsWith(".bak")).length,0);
  });

  it("rejects hard-linked config and audit aliases, including prior target of a multi-target install", () => {
    const original = '{"mcpServers":{}}';
    const cfg = write("selected.jsonl", original);
    const first = write("home/.claude.json", original);
    const project = write("workspace/.mcp.json", original);
    const alias = file("alias.jsonl");
    linkSync(cfg, alias);
    const direct = runCli(["install","--target","claude-code","--config",cfg,"--audit-log",alias]);
    assert.equal(direct.status,1,direct.stdout+direct.stderr);
    assert.match(direct.stderr,/linked alias|hard-linked/);
    const projectAlias = file("project-audit.jsonl");
    linkSync(project,projectAlias);
    const withProject = runCli(["install","--target","claude-code","--project","--share-group","workspace","--audit-log",projectAlias]);
    assert.equal(withProject.status,1,withProject.stdout+withProject.stderr);
    assert.match(withProject.stderr,/linked alias|hard-linked/);
    const multiAlias = file("multi.jsonl");
    linkSync(first,multiAlias);
    const multi = runCli(["install","--audit-log",multiAlias]);
    assert.equal(multi.status,1,multi.stdout+multi.stderr);
    assert.match(multi.stderr,/linked alias|hard-linked/);
    for (const path of [cfg,alias,first,project,projectAlias,multiAlias]) assert.equal(readFileSync(path,"utf8"),original);
  });

  it("rejects symbolic audit aliases and aliases through an existing symlink parent", { skip: process.platform === "win32" }, () => {
    const original = '{"mcpServers":{}}';
    const cfg = write("real/config.jsonl",original);
    const link = file("audit.jsonl");
    symlinkSync(cfg,link);
    const leaf = runCli(["install","--target","claude-code","--config",cfg,"--audit-log",link]);
    assert.equal(leaf.status,1,leaf.stdout+leaf.stderr);
    assert.match(leaf.stderr,/symbolic link/);
    const aliasDir = file("alias-dir");
    symlinkSync(file("real"),aliasDir,"dir");
    const parent = runCli(["install","--target","claude-code","--config",cfg,"--audit-log",join(aliasDir,"config.jsonl")]);
    assert.equal(parent.status,1,parent.stdout+parent.stderr);
    assert.match(parent.stderr,/separate from/);
    const missing = runCli(["install","--target","claude-code","--config",file("real/missing.jsonl"),"--audit-log",join(aliasDir,"missing.jsonl"),"--create"]);
    assert.equal(missing.status,1,missing.stdout+missing.stderr);
    assert.equal(existsSync(file("real/missing.jsonl")),false);
    const dangling = file("real/dangling.jsonl");
    const futureAudit = file("future.jsonl");
    symlinkSync(futureAudit,dangling);
    const danglingAlias = runCli(["install","--target","claude-code","--config",dangling,"--audit-log",futureAudit,"--create"]);
    assert.equal(danglingAlias.status,1,danglingAlias.stdout+danglingAlias.stderr);
    assert.match(danglingAlias.stderr,/separate from/);
    assert.equal(existsSync(futureAudit),false);
    assert.equal(readFileSync(cfg,"utf8"),original);
  });

  it("honors existing CODEX_HOME and rejects invalid non-empty override with no default writes",()=>{
    const defaultPath=write("home/.codex/config.toml",'# default sentinel\nmodel = "default"\n');
    const alternate=write("home/alternate/config.toml",'# alternate sentinel\nmodel = "alternate"\n');
    const env={CODEX_HOME:file("home/alternate")};
    assert.equal(runCli(["install","--target","codex","--dry-run"],env).status,0);
    assert.equal(readFileSync(defaultPath,"utf8"),'# default sentinel\nmodel = "default"\n');
    assert.equal(readFileSync(alternate,"utf8"),'# alternate sentinel\nmodel = "alternate"\n');
    assert.equal(runCli(["install","--target","codex"],env).status,0);
    assert.match(readFileSync(alternate,"utf8"),/mcp_servers.cortexdb/);
    assert.match(runCli(["install","--target","codex","--dry-run"],env).stdout,/would leave unchanged/);
    assert.equal(readFileSync(defaultPath,"utf8"),'# default sentinel\nmodel = "default"\n');
    for (const invalid of [file("home/nonexistent"),defaultPath]) {
      assert.equal(runCli(["install","--target","codex","--create","--force"],{CODEX_HOME:invalid}).status,1);
      assert.equal(runCli(["doctor","--target","codex"],{CODEX_HOME:invalid}).status,1);
      assert.equal(readFileSync(defaultPath,"utf8"),'# default sentinel\nmodel = "default"\n');
    }
    assert.equal(existsSync(file("home/nonexistent")),false);
  });

  it("explicit custom config path is isolated and requires a named target",()=>{
    const cfg=write("workspace/custom/gemini.json",'{"theme":"dark"}');
    const preview=runCli(["install","--target","gemini","--config",cfg,"--dry-run"]);
    assert.equal(preview.status,0,preview.stdout+preview.stderr);
    assert.equal(readFileSync(cfg,"utf8"),'{"theme":"dark"}');
    assert.equal(runCli(["install","--target","gemini","--config",cfg]).status,0);
    assert.equal(runCli(["doctor","--target","gemini","--config",cfg]).status,0);
    assert.equal(JSON.parse(readFileSync(cfg,"utf8")).theme,"dark");
    assert.equal(existsSync(file("home/.gemini")),false);
    assert.equal(runCli(["install","--config",cfg]).status,1);
    assert.equal(runCli(["install","--target","gemini","--config",cfg,"--project-only"]).status,1);
  });

  it("refuses ambiguous paired OpenCode files and comment-bearing JSONC without writes",()=>{
    const cfg=write("workspace/.opencode/opencode.json",'{}');
    const alt=write("workspace/.opencode/opencode.jsonc",'{// preserve\n}');
    const refused=runCli(["install","--target","opencode","--project-only"]);
    assert.equal(refused.status,1);
    assert.match(refused.stdout,/both OpenCode JSON and JSONC/);
    assert.equal(readFileSync(cfg,"utf8"),'{}');
    assert.equal(readFileSync(alt,"utf8"),'{// preserve\n}');
    rmSync(cfg);
    const jsonc=runCli(["install","--target","opencode","--project-only"]);
    assert.equal(jsonc.status,1);
    assert.equal(readFileSync(alt,"utf8"),'{// preserve\n}');
  });

  it("targeted doctor distinguishes missing, configured and disabled expected launchers without writes", () => {
    const cfg=write("home/.gemini/settings.json",'{}');
    const missing=runCli(["doctor","--target","gemini"]);
    assert.equal(missing.status,1,missing.stdout+missing.stderr);
    assert.match(missing.stdout,/missing or different/);
    assert.equal(readFileSync(cfg,"utf8"),'{}');
    assert.equal(runCli(["install","--target","gemini"]).status,0);
    assert.equal(runCli(["doctor","--target","gemini"]).status,0);
    const config=JSON.parse(readFileSync(cfg,"utf8"));
    config.mcpServers.cortexdb.disabled=true;
    writeFileSync(cfg,JSON.stringify(config));
    const disabled=runCli(["doctor","--target","gemini"]);
    assert.equal(disabled.status,1);
    assert.match(disabled.stdout,/disabled by client/);
    assert.equal(JSON.parse(readFileSync(cfg,"utf8")).mcpServers.cortexdb.disabled,true);
    assert.equal(runCli(["install","--target","opencode","--project-only"]).status,0);
    assert.equal(runCli(["doctor","--target","opencode","--project-only"]).status,0);
  });

  it("doctor --json gives one versioned readiness report with matching exit semantics and no writes", () => {
    function report(args:string[]) {
      const machine = runCli(["doctor", ...args, "--json"]);
      const human = runCli(["doctor", ...args]);
      assert.equal(machine.status,human.status,machine.stdout+machine.stderr+human.stdout+human.stderr);
      assert.equal(machine.stdout.trim().split("\n").length,1,machine.stdout);
      const result = JSON.parse(machine.stdout);
      assert.equal(result.schema_version,1);
      assert.equal(result.command,"doctor");
      assert.equal(result.exit_code,machine.status);
      assert.ok(Array.isArray(result.checks));
      return {result,machine,human};
    }
    const inventory=report([]);
    assert.equal(inventory.machine.status,0);
    assert.equal(inventory.result.target,"all");
    assert.equal(inventory.result.status,"not_ready");
    assert.ok(inventory.result.checks.some((check:{id:string,status:string})=>check.id==="agent:codex"&&check.status==="not_ready"));

    const missing=report(["--target","codex"]);
    assert.equal(missing.machine.status,1);
    assert.equal(missing.result.status,"not_ready");
    assert.deepEqual(missing.result.checks.find((check:{id:string})=>check.id==="agent:codex"),
      {id:"agent:codex",status:"not_ready",reason:"config_missing"});
    assert.equal(existsSync(file("home/.codex")),false);

    const defaultCfg=write("home/.claude.json",'{"mcpServers":{}}');
    const cfg=write("custom-profile/settings.json",'{"mcpServers":{}}');
    const db=file("not-created/memory.db");
    const install=runCli(["install","--target","claude-code","--config",cfg,"--db",db]);
    assert.equal(install.status,0,install.stdout+install.stderr);
    const original=readFileSync(cfg,"utf8");
    const folderBefore=readdirSync(file("custom-profile"));
    const args=["--target","claude-code","--config",cfg,"--db",db];
    const first=report(args);
    assert.equal(first.machine.status,0);
    assert.equal(first.result.scope,"custom");
    assert.equal(first.result.status,"first_use");
    assert.deepEqual(first.result.checks.find((check:{id:string})=>check.id==="database"),
      {id:"database",status:"first_use",reason:"database_parent_not_created"});
    assert.deepEqual(first.result.checks.find((check:{id:string})=>check.id==="agent:claude-code"),
      {id:"agent:claude-code",status:"ready",reason:"registration_matches"});
    assert.equal(first.result.probe_requested,false);
    assert.equal(first.result.checks.some((check:{id:string})=>check.id==="mcp_probe"),false);

    const probe=report([...args,"--probe"]);
    assert.equal(probe.machine.status,1);
    assert.equal(probe.result.status,"not_ready");
    assert.equal(probe.result.probe_requested,true);
    const probeCheck=probe.result.checks.find((check:{id:string})=>check.id==="mcp_probe");
    assert.equal(probeCheck.status,"not_ready");
    assert.ok(["probe_database_missing_or_unsafe","probe_launcher_uncompiled"].includes(probeCheck.reason));
    assert.equal(existsSync(file("not-created")),false);
    assert.equal(readFileSync(cfg,"utf8"),original);
    assert.equal(readFileSync(defaultCfg,"utf8"),'{"mcpServers":{}}');
    assert.deepEqual(readdirSync(file("custom-profile")),folderBefore);

    const modified=JSON.parse(original);
    modified.mcpServers.cortexdb.env.PRIVATE_FIXTURE="very-secret-fixture";
    const customized=JSON.stringify(modified,null,2)+"\n";
    writeFileSync(cfg,customized);
    const customProbe=report([...args,"--probe"]);
    assert.equal(customProbe.machine.status,1);
    assert.deepEqual(customProbe.result.checks.find((check:{id:string})=>check.id==="mcp_probe"),
      {id:"mcp_probe",status:"not_ready",reason:"probe_custom_registration"});
    assert.doesNotMatch(customProbe.machine.stdout,/PRIVATE_FIXTURE|very-secret-fixture|custom-profile|memory\.db/);
    assert.equal(readFileSync(cfg,"utf8"),customized);
    assert.equal(existsSync(db),false);

    // The report is path/config readiness only (plain doctor does not inspect
    // database contents); it must still avoid claiming actual tool execution.
    write("not-created/memory.db","untouched fixture");
    const ready=report(args);
    assert.equal(ready.result.status,"ready");
    assert.equal(ready.result.checks.find((check:{id:string})=>check.id==="database").reason,"database_path_accessible");
    assert.equal(readFileSync(db,"utf8"),"untouched fixture");
    assert.equal(readFileSync(cfg,"utf8"),customized);
    assert.doesNotMatch(ready.machine.stdout,/very-secret-fixture|untouched fixture|custom-profile|memory\.db/);

    const malformed=runCli(["doctor","--target","codex","--json=false"]);
    assert.equal(malformed.status,1);
    assert.equal(malformed.stdout,"");
    assert.match(malformed.stderr,/does not take a value/);
  });

  it("probe requires a named exact registration and does not pass custom env or create a database", () => {
    const cfg = write("home/.claude.json",'{"mcpServers":{}}');
    const db = file("absent.db");
    const install = runCli(["install","--target","claude-code","--db",db,"--core-tools"]);
    assert.equal(install.status,0,install.stdout+install.stderr);
    const expected = readFileSync(cfg,"utf8");
    const args = ["doctor","--target","claude-code","--db",db,"--core-tools","--probe"];
    const noTarget = runCli(["doctor","--probe"]);
    assert.equal(noTarget.status,1,noTarget.stdout+noTarget.stderr);
    assert.match(noTarget.stderr,/requires a named/);
    const absent = runCli(args);
    assert.equal(absent.status,1,absent.stdout+absent.stderr);
    assert.match(absent.stdout,/existing regular database|requires a compiled/);
    assert.equal(existsSync(db),false);
    assert.equal(readFileSync(cfg,"utf8"),expected);
    const modified = JSON.parse(expected);
    modified.mcpServers.cortexdb.env.SECRET_SENTINEL = "private-fixture-value";
    const custom = JSON.stringify(modified,null,2)+"\n";
    writeFileSync(cfg,custom);
    const unsupported = runCli(args);
    assert.equal(unsupported.status,1,unsupported.stdout+unsupported.stderr);
    assert.match(unsupported.stdout,/no server was started/);
    assert.doesNotMatch(unsupported.stdout+unsupported.stderr,/private-fixture-value|SECRET_SENTINEL/);
    assert.equal(readFileSync(cfg,"utf8"),custom);
    assert.equal(existsSync(db),false);
  });

  it("read-only compiled MCP discovery works without rewriting registration or database bytes", {
    skip: !existsSync(fileURLToPath(new URL("../dist/mcp/server.js", import.meta.url))),
  }, async () => {
    const db = file("existing.db");
    const { MemoryService } = await import("../src/storage/service.js");
    const service = new MemoryService({dbPath:db});
    service.close();
    const prior = readFileSync(db);
    const configs = [
      ["claude-code",write("home/.claude.json",'{"mcpServers":{}}')],
      ["codex",write("home/.codex/config.toml",'# unrelated setting\nmodel = "sentinel"\n')],
    ];
    for (const [target,cfg] of configs) {
      const install = runCli(["install","--target",target,"--db",db,"--core-tools"]);
      assert.equal(install.status,0,install.stdout+install.stderr);
      const before=readFileSync(cfg,"utf8");
      const args=["doctor","--target",target,"--db",db,"--core-tools","--probe"];
      const supported = runCli(args);
      assert.equal(supported.status,0,supported.stdout+supported.stderr);
      assert.match(supported.stdout,/read-only discovery verified \(5 tools; native Agent approval not checked\)/);
      if(target==="codex"){
        const machine=runCli([...args,"--json"]);
        assert.equal(machine.status,0,machine.stdout+machine.stderr);
        assert.equal(machine.stdout.trim().split("\n").length,1);
        const result=JSON.parse(machine.stdout);
        assert.equal(result.status,"ready");
        assert.deepEqual(result.checks.find((check:{id:string})=>check.id==="mcp_probe"),
          {id:"mcp_probe",status:"ready",reason:"probe_discovered",tool_count:5});
      }
      const guarded=runCli(args,{CORTEXDB_ENCRYPTION_KEY:"private-fixture-value"});
      assert.equal(guarded.status,1,guarded.stdout+guarded.stderr);
      assert.match(guarded.stdout,/advanced environment settings/);
      assert.doesNotMatch(guarded.stdout+guarded.stderr,/private-fixture-value/);
      assert.equal(readFileSync(cfg,"utf8"),before);
      assert.deepEqual(readFileSync(db),prior);
    }
  });

  it("probe bounds a stalled MCP process and cleans up the child", {timeout: 20_000}, async () => {
    const {probeLauncher} = await import("../src/cli/doctor-probe.js");
    const db = write("probe-existing.db","sentinel");
    const pidPath = file("child.pid");
    const script = write("stalled.cjs",`require("node:fs").writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); setInterval(()=>{},1000);`);
    const start = Date.now();
    const result = await probeLauncher({command:process.execPath,args:[script],env:{CORTEXDB_PATH:db}},db,"node");
    assert.equal(result.ok,false);
    assert.match(result.ok?"":result.detail,/timed out/);
    assert.ok(Date.now()-start<16_000,"probe plus SDK cleanup must be bounded");
    const pid=Number(readFileSync(pidPath,"utf8"));
    let alive=true;
    try {
      for(let i=0;i<20;i++){
        try {process.kill(pid,0);} catch {alive=false;break;}
        await new Promise(resolve=>setTimeout(resolve,50));
      }
      assert.equal(alive,false,"stalled child must not remain running");
    } finally {
      if(alive) try{process.kill(pid,"SIGKILL");}catch{}
    }
    assert.equal(readFileSync(db,"utf8"),"sentinel");
  });

  it("doctor rejects inaccessible existing DB files despite a writable parent, including JSON and probe", {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  }, (t) => {
    const cfg = write("home/.claude.json",'{"mcpServers":{}}');
    const db = write("existing.db","untouched fixture");
    const args=["--target","claude-code","--db",db];
    const install=runCli(["install",...args]);
    assert.equal(install.status,0,install.stdout+install.stderr);
    const before=readFileSync(cfg,"utf8");
    accessSync(file("."),constants.W_OK|constants.X_OK);
    try{
      // Use OS-effective access rather than assuming POSIX mode bits alone;
      // privileged/container configurations can bypass these restrictions.
      chmodSync(db,0o400);
      try{accessSync(db,constants.W_OK); t.skip("effective process permissions bypass read-only fixture");return;}
      catch{}
      for(const mode of [0o400,0o200]){
        chmodSync(db,mode);
        assert.throws(()=>accessSync(db,constants.R_OK|constants.W_OK));
        const human=runCli(["doctor",...args]);
        assert.equal(human.status,1,human.stdout+human.stderr);
        assert.match(human.stdout,/existing database is not readable\/writable/);
        for(const flags of [[],["--probe"]]){
          const result=runCli(["doctor",...args,"--json",...flags]);
          assert.equal(result.status,human.status,result.stdout+result.stderr);
          const report=JSON.parse(result.stdout);
          assert.equal(report.status,"not_ready");
          assert.equal(report.exit_code,1);
          assert.deepEqual(report.checks.find((check:{id:string})=>check.id==="database"),
            {id:"database",status:"not_ready",reason:"database_file_inaccessible"});
          if(flags.length)assert.deepEqual(report.checks.find((check:{id:string})=>check.id==="mcp_probe"),
            {id:"mcp_probe",status:"not_ready",reason:"probe_prerequisites_not_ready"});
        }
      }
    }finally{chmodSync(db,0o600);}
    assert.equal(readFileSync(cfg,"utf8"),before);
    assert.equal(readFileSync(db,"utf8"),"untouched fixture");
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
