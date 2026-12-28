import assert from "node:assert/strict";
import { it } from "node:test";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { injectTomlServer, writeAgentConfig, validateTomlSnippet, findTomlTable, tomlServerDisabled, type ServerEntry } from "../src/cli/config-writer.js";
import { probeSupportsRegistration } from "../src/cli/doctor-probe.js";

const entry: ServerEntry = { command: "/absolute/node", args: ["/absolute/server.js"], env: { CORTEXDB_PATH: "/absolute/memory.db" } };
const fixtures = [
  '# native Codex preferences\nmodel = "gpt-example"\n' +
    'notify = [\n  "python3", # retain this comment\n  "/fixture/notify.py",\n]\n' +
    '[projects."/work/project v2.4 [alpha]#1"]\ntrust_level = "trusted"\n',
  '[projects."C:\\\\Users\\\\fixture\\\\repo.name"] # quoted Windows project path\ntrust_level = "untrusted"\n' +
    '[mcp_servers.other]\ncommand = "node"\nargs = [\n"other.js",\n"fake [mcp_servers.cortexdb] # literal",\n]\n',
  '# comment with """ should not be interpreted as a value\n["mcp_servers.cortexdb"]\ncustom = [\n  [1,2],\n  [3,4],\n]\n[projects.\'/fixture/with=hash#marks\']\ntrust_level = "trusted"\n',
];

it("installs into quoted native project trust sections and multiline arrays without altering other bytes", () => {
  for (const source of fixtures) {
    assert.equal(validateTomlSnippet(source).ok, true);
    const dir = mkdtempSync(join(tmpdir(), "cortex-codex-config-"));
    try {
      const file = join(dir, "config.toml");
      writeFileSync(file, source);
      const preview = writeAgentConfig(file, "toml", "cortexdb", entry, { preview: true });
      assert.equal(preview.action, "updated");
      assert.equal(readFileSync(file, "utf8"), source);
      assert.deepEqual(readdirSync(dir), ["config.toml"]);
      const result = writeAgentConfig(file, "toml", "cortexdb", entry);
      assert.equal(readFileSync(result.backup!, "utf8"), source);
      const installed = readFileSync(file, "utf8");
      assert.ok(installed.startsWith(source));
      assert.ok(findTomlTable(installed, "mcp_servers.cortexdb"));
      assert.equal(writeAgentConfig(file, "toml", "cortexdb", entry).action, "unchanged");
      assert.equal(probeSupportsRegistration(installed, "toml", entry), true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

it("updates complete multiline managed args while retaining old comments and unowned preferences", () => {
  const source = '[mcp_servers."cortexdb"]\ncommand = "old"\nargs = [ # explain launch\n  "old.js", # original path\n] # trailing\n' +
    'startup_timeout_sec = 45\n[projects."/x.y/z"]\ntrust_level = "trusted"\n' +
    '[mcp_servers.cortexdb.env]\nCORTEXDB_PATH = "old.db"\nMY_SETTING = "keep"\n';
  const installed = injectTomlServer(source, "cortexdb", entry).content;
  assert.match(installed, /args = \["\/absolute\/server.js"\] # trailing/);
  for (const text of ["# explain launch", "# original path", "startup_timeout_sec = 45", '[projects."/x.y/z"]\ntrust_level = "trusted"', 'MY_SETTING = "keep"']) {
    assert.ok(installed.includes(text));
  }
  assert.equal(installed.includes('"old.js"'), false);
  assert.equal(validateTomlSnippet(installed).ok, true);
  assert.equal(injectTomlServer(installed, "cortexdb", entry).changed, false);
  assert.equal(probeSupportsRegistration(installed, "toml", entry), false, "custom launch needs native review");
});

it("recognizes quoted target and nonadjacent env tables for read-only doctor without executing stored settings", () => {
  const source = '[mcp_servers."cortexdb"]\ncommand = "/absolute/node" # command\nargs = ["/absolute/server.js"]\n' +
    '[projects."/project [1]"]\ntrust_level = "trusted"\n[mcp_servers.cortexdb.env]\nCORTEXDB_PATH = "/absolute/memory.db"\n';
  assert.equal(injectTomlServer(source, "cortexdb", entry).changed, false);
  assert.equal(probeSupportsRegistration(source, "toml", entry), true);
  assert.equal(probeSupportsRegistration(source.replace('/absolute/node', '/other/node'), "toml", entry), false);
  assert.equal(probeSupportsRegistration(source.replace('CORTEXDB_PATH =', 'TOKEN = "sensitive-fixture"\nCORTEXDB_PATH ='), "toml", entry), false);
  assert.equal(tomlServerDisabled(source.replace('command =', '"enabled" = false\ncommand ='), "cortexdb"), true);
  assert.equal(tomlServerDisabled(source + 'enabled = false\n', "cortexdb"), false, "env assignment is not a server disable flag");
});

it("refuses unsafe array, escaped alias, nested scalar and dotted env collisions before backing up or writing", () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-codex-reject-"));
  try {
    const path = join(dir, "config.toml");
    for (const source of [
      'notify = [\n"unclosed",\n[mcp_servers.cortexdb]\ncommand = "malicious-fixture"\n',
      'notify = [\n{foo =\n1},\n]\n',
      'developer_instructions = """\n[mcp_servers.cortexdb]\n"""\n',
      '["mcp\\u005fservers".cortexdb]\ncommand = "old"\n',
      '[mcp_servers.cortexdb.args]\nvalue = "old"\n',
      '[mcp_servers.cortexdb.env.CORTEXDB_PATH]\nvalue = "old"\n',
      '[mcp_servers.cortexdb.env]\nCORTEXDB_PATH.other = "old"\n',
      '[[mcp_servers]]\nname = "old"\n',
    ]) {
      writeFileSync(path, source);
      for (const preview of [true, false]) {
        assert.throws(() => writeAgentConfig(path, "toml", "cortexdb", entry, { preview }), /manual review|invalid TOML/);
        assert.equal(readFileSync(path, "utf8"), source);
        assert.deepEqual(readdirSync(dir), ["config.toml"]);
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("recognizes uppercase eight-digit escapes exactly and rejects aliases without writes", () => {
  const source = '["mcp\\U0000005Fservers".cortexdb]\ncommand = "old"\n';
  assert.equal(validateTomlSnippet(source).ok, true);
  assert.throws(() => injectTomlServer(source, "cortexdb", entry), /manual review/);
  assert.equal(probeSupportsRegistration(source, "toml", entry), false);
  const safe = '[projects."/fixture/\\U0001F642.repo"]\ntrust_level = "untrusted"\n';
  assert.ok(injectTomlServer(safe, "cortexdb", entry).content.startsWith(safe));
});

it("checks duplicate key and namespace declarations without confusing independent array-table entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-toml-collision-"));
  try {
    const file = join(dir, "config.toml");
    for (const source of [
      '[projects.demo]\ntrust_level = "trusted"\ntrust_level = "untrusted"\n',
      '[projects.demo]\ntrust_level = "trusted"\n[projects."demo"]\ntrust_level = "untrusted"\n',
      '[mcp_servers.cortexdb]\ncustom = 1\n"custom" = 2\n',
      'foo.bar = 1\n[foo]\nx = 2\n',
      '[foo.bar]\nx = 1\n[foo]\nbar.y = 2\n',
      '[foo]\nbar = { key = 1 }\n[foo.bar.nested]\nx = 2\n',
      'foo = { key = 1, "key" = 2 }\n',
      'foo = { a.b = 1, a = 2 }\n',
      '[[a]]\nx=1\n[a]\nx=2\n',
      '# invalid comment \u0001\n',
      'foo = \"synthetic-token\"\nfoo = 2\n',
      'foo = 1\r\nbar = 2\n',
      '__proto__ = 1\n',
      'date = 2026-02-30\n',
      'date = 2026-01-01T12:00:00+99:99\n',
      'foo = 1\u00a0\n',
      '\u00a0[projects.demo]\nx=1\n',
      '# invalid DEL \u007f\n',
    ]) {
      writeFileSync(file, source);
      for (const preview of [true,false]) {
        assert.throws(() => writeAgentConfig(file, "toml", "cortexdb", entry, { preview }), (error: Error) => {
          assert.match(error.message, /invalid TOML/);
          assert.ok(!error.message.includes("synthetic-token"));
          return true;
        });
        assert.equal(readFileSync(file, "utf8"), source);
        assert.deepEqual(readdirSync(dir), ["config.toml"]);
      }
    }
    for (const valid of [
      '[[plugins]]\nx=1\n[plugins.settings]\ny=1\n[[plugins]]\nx=2\n[plugins.settings]\ny=2\n',
      '[a]\nb.c=1\nb.d=2\n[a.b.e]\nx=3\n',
      'options = { a.b = 1, a.c = 2 }\n',
      'date = 2024-02-29\ntime = 23:59:59.125\npoint = 2024-02-29T07:32:00+08:00\n',
    ]) {
      assert.equal(validateTomlSnippet(valid).ok, true);
      assert.ok(injectTomlServer(valid, "cortexdb", entry).content.startsWith(valid));
    }
  } finally { rmSync(dir, {recursive:true,force:true}); }
});
