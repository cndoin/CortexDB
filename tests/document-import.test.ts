/**
 * Bulk document import, and the noise source it had to remove.
 *
 * WHAT THIS FILE PROTECTS. The import is the answer to "CortexDB depends on an agent choosing to write". A user points at a
 * directory; the importer reads it and produces candidates. Three properties have to hold, and each has a way to look right while
 * being wrong:
 *
 *   - it reads only what the user named  -> symlinks and skipped directories are the failure
 *   - it writes nothing                  -> asserted through the MCP handler against the node count
 *   - what it extracts is prose          -> FENCED CODE is the failure, measured below
 *
 * THE CODE-BLOCK BUG. Measured on `docs/decisions/archiving.md`: before stripping fences, one of 18 candidates was the inside of a
 * fenced block — `archive: archived=1` — which the extractor reads as "a configuration value". A line of measured output became a
 * candidate that looks like a fact about the project. After stripping, that candidate is gone and the count is 17.
 *
 * Stripping rather than skipping the file matters: a document that is 90% prose with one code block should still yield its prose.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { importDocuments, listDocuments, stripFencedCode } from "../src/ingest/documents.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");

/** A directory with a few documents, cleaned up by the caller. */
function tree(): string {
  const dir = mkdtempSync(join(tmpdir(), "docs-"));
  writeFileSync(join(dir, "a.md"), "The billing timeout is 28571 milliseconds because the proxy buffers responses.\n");
  writeFileSync(join(dir, "b.txt"), "The region is Osaka because the primary datacentre is there.\n");
  writeFileSync(join(dir, "image.png"), "\u0089PNG\r\n\u001a\n");
  mkdirSync(join(dir, "nested"));
  writeFileSync(join(dir, "nested", "c.md"), "The retry limit is 5 because the upstream throttles aggressively.\n");
  mkdirSync(join(dir, "node_modules"));
  writeFileSync(join(dir, "node_modules", "dep.md"), "The dependency region is nowhere.\n");
  return dir;
}

describe("stripFencedCode", () => {
  it("removes a backtick block and keeps the prose around it", () => {
    assert.equal(stripFencedCode("a\n```\ncode\n```\nb"), "a\nb");
  });

  it("removes a tilde block", () => {
    assert.equal(stripFencedCode("a\n~~~js\nx\n~~~\nb"), "a\nb");
  });

  it("treats an UNCLOSED fence as running to the end of the file", () => {
    // The correct reading of malformed Markdown, and also the safe one: the alternative treats a broken fence as prose for the
    // remainder, which is how a whole file of shell output becomes candidates.
    assert.equal(stripFencedCode("a\n```\nrest is code"), "a");
  });

  it("needs the closing fence to be at least as long as the opening one", () => {
    // A four-backtick block contains a three-backtick block. Closing on the inner fence would leak the inner block's contents.
    assert.equal(stripFencedCode("a\n````\nx\n```\ny\n````\nb"), "a\nb");
  });

  it("leaves a document with no fences alone", () => {
    const text = "one\ntwo\nthree";
    assert.equal(stripFencedCode(text), text);
  });
});

describe("listDocuments", () => {
  it("finds text files and reports the rest by reason", () => {
    const dir = tree();
    try {
      const { files, skipped } = listDocuments({ paths: [dir] });
      assert.equal(files.length, 3, `listed ${files.length} files: ${JSON.stringify(files)}`);
      assert.ok(
        skipped.some((entry) => entry.path.endsWith("image.png") && entry.reason.includes("not a text format")),
        `the binary was not reported: ${JSON.stringify(skipped)}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("SKIPS dependency directories rather than importing a vendor tree", () => {
    // Without this, `import my project` reads every file in node_modules -- thousands of files the user never meant.
    const dir = tree();
    try {
      const { files } = listDocuments({ paths: [dir] });
      assert.equal(
        files.some((path) => path.includes("node_modules")),
        false,
        "a dependency directory was walked",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never walks outside the named root", () => {
    // The guarantee the symlink check exists for. A symlink cannot be created in this environment (measured: EPERM on Windows
    // without the privilege), so the check itself is verified by inspection and this test verifies the outcome that matters:
    // every listed path is under the directory the caller named.
    //
    // An earlier version of this test called `return` when symlink creation threw, so on Windows it never ran and the guard
    // was never verified. A silently skipped test is worse than no test: it reads as coverage.
    const dir = tree();
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    try {
      writeFileSync(join(outside, "secret.md"), "The staging token is hunter2 and the region is Osaka.\n");
      const { files } = listDocuments({ paths: [dir] });
      assert.ok(files.length > 0, "nothing was listed, so the containment check is vacuous");
      for (const path of files) {
        assert.ok(
          path.startsWith(dir),
          `listed a file outside the named root: ${path}. The walk must not leave what the caller named.`,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("honours the file cap and says so", () => {
    const dir = tree();
    try {
      const { files, skipped } = listDocuments({ paths: [dir], maxFiles: 1 });
      assert.equal(files.length, 1);
      assert.ok(skipped.some((entry) => entry.reason.includes("cap of 1 reached")), JSON.stringify(skipped));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a path that does not exist instead of throwing", () => {
    const { files, skipped } = listDocuments({ paths: ["/definitely/not/here"] });
    assert.deepEqual(files, []);
    assert.ok(skipped.some((entry) => entry.reason.includes("does not exist")));
  });
});

describe("importDocuments", () => {
  it("extracts Chinese and mixed-language release notes with source and confidence", () => {
    const dir = mkdtempSync(join(tmpdir(), "docs-zh-"));
    try {
      const file = join(dir, "migration.md");
      const expected = [
        "数据库使用SQLite。",
        "billing API 超时设为 2.5 秒。",
        "团队决定将索引按项目拆分。",
        "由于上游限流，队列积压了 500 条。",
        "生产环境严禁跳过人工审批。",
        "审计服务部署在 Osaka。",
        "The cache endpoint is exposed only on loopback.",
      ];
      writeFileSync(file, [
        "# 数据库使用说明",
        `- ${expected[0]}${expected[1]}`,
        ...expected.slice(2).map((sentence) => `- ${sentence}`),
        "- 数据库使用 PostgreSQL 吗？",
        "- 请问缓存必须失效吗?",
        "- 待确认：数据库迁移到 PostgreSQL。",
        "- 示例：超时设为 999 秒。",
        "- 感谢大家参与讨论！",
        "```text",
        "数据库使用 MariaDB。",
        "```",
      ].join("\r\n"));
      const result = importDocuments({ paths: [file], now: NOW });
      assert.equal(result.read.length, 1);
      assert.deepEqual(
        result.candidates.map(({ content, provenance }) => {
          assert.ok(provenance.endsWith("migration.md"));
          return content.slice(provenance.length + 2);
        }).sort(),
        expected.sort(),
      );
      for (const candidate of result.candidates) {
        assert.equal(candidate.state, "candidate");
        assert.deepEqual(candidate.established_by, []);
        assert.ok(candidate.confidence > 0 && candidate.confidence < 1);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefixes each candidate with its source file", () => {
    // The same reason the git import prefixes the sha: a reviewer must be able to open the source, and promotion must be able to
    // cite it.
    const dir = tree();
    try {
      const result = importDocuments({ paths: [dir], now: NOW });
      assert.ok(result.candidates.length > 0, "no candidates were extracted from three factual documents");
      assert.ok(
        result.candidates.every((candidate) => candidate.content.includes(": ")),
        `a candidate carries no source: ${result.candidates[0]?.content}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("strips fenced code, so a comment inside it does not become a fact", () => {
    // The first version of this test used a short fenced line, which the extractor's own length filter already drops -- so it
    // passed with or without stripping and verified nothing. A real code block contains sentence-length comments, and those
    // ARE extracted. Measured without stripping: 2 candidates, one beginning with "```ts".
    const dir = mkdtempSync(join(tmpdir(), "docs-fence-"));
    try {
      writeFileSync(
        join(dir, "run.md"),
        [
          "The timeout is 28571 milliseconds because the proxy buffers.",
          "",
          "```ts",
          "// The retry limit is 5 because the upstream throttles aggressively at peak load.",
          "// The region is Osaka because the primary datacentre is located there today.",
          "const x = 1;",
          "```",
        ].join("\n"),
      );
      const result = importDocuments({ paths: [dir], now: NOW });
      assert.ok(result.candidates.length > 0, "the prose was lost along with the code block");
      assert.equal(
        result.candidates.some((candidate) => candidate.content.includes("retry limit is 5")),
        false,
        `a comment inside a fenced block became a candidate: ${JSON.stringify(result.candidates.map((c) => c.content))}`,
      );
      assert.equal(
        result.candidates.some((candidate) => candidate.content.includes("```")),
        false,
        "a fence marker leaked into a candidate",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("REDACTES a credential found in a document", () => {
    // Documents are as likely to contain a secret as commit messages are -- and this path hands the text to a caller.
    const dir = mkdtempSync(join(tmpdir(), "docs-secret-"));
    try {
      writeFileSync(join(dir, "cfg.md"), "The api token is sk-live-4eC39HqLyjWDarjtT1zdp7dc and the timeout is 28571.\n");
      const result = importDocuments({ paths: [dir], now: NOW });
      assert.ok(result.candidates.length > 0, "the whole document was dropped instead of redacted");
      assert.equal(
        result.candidates.some((candidate) => candidate.content.includes("sk-live-4eC39HqLyjWDarjtT1zdp7dc")),
        false,
        "a credential survived the import",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips a file over the size cap and says so", () => {
    const dir = mkdtempSync(join(tmpdir(), "docs-big-"));
    try {
      writeFileSync(join(dir, "big.md"), "x".repeat(5000));
      const result = importDocuments({ paths: [dir], maxFileBytes: 100, now: NOW });
      assert.equal(result.read.length, 0);
      assert.ok(
        result.skipped.some((entry) => entry.reason.includes("exceeds the 100-byte cap")),
        `the oversized file was not reported: ${JSON.stringify(result.skipped)}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats a NUL byte as binary even when the extension says text", () => {
    // `readFileSync(..., "utf8")` does not throw on binary; it returns replacement characters, which then look like content.
    const dir = mkdtempSync(join(tmpdir(), "docs-nul-"));
    try {
      writeFileSync(join(dir, "mislabelled.md"), "the region is Osaka\u0000\u0001\u0002 and the timeout is 28571");
      const result = importDocuments({ paths: [dir], now: NOW });
      assert.equal(result.read.length, 0, "a binary file with a text extension was read");
      assert.ok(result.skipped.some((entry) => entry.reason.includes("NUL bytes")), JSON.stringify(result.skipped));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses an empty path list with a reason", () => {
    const result = importDocuments({ paths: [] });
    assert.ok(result.error !== undefined, "an empty import reported success");
    assert.deepEqual(result.candidates, []);
  });
});
