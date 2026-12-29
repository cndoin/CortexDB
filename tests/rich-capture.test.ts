import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

// Minimal OOXML archive with one paragraph: "The worker uses the ivory queue."
const docx = Buffer.from(
  "UEsDBBQAAAAIALm8il10JJxTvwAAAD4BAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbJWQMU7EQAxFrxJNi3a8oqBASRqgBQouYE2cZMTYHo29S7g9ygJb0FH7/f++3L99VrJu4yI2hNW93gNYWonRolaSjcusjdEtalugYnrHheD2eLyDpOIkfvC9I4z9I814Kt49bU5iWWUIjYqF7uEb3F1DwFpLTuhZBc4y/bEcfgyxUbkwtuZqNxuXAGP/cqbW8kTdKzZ/RqYhwIe2CSZNJybxuIP/8uk850TX/N5WmyYyy7JwidcLY5bfHXB52/gFUEsDBBQAAAAIALm8il1LHr73iAAAAPAAAAALAAAAX3JlbHMvLnJlbHONzzEOAiEQBdCrkDnAzmphYZatbGzNXoDAsBCBIcBGvL2NxWosbH9+3s+fbhRU85yq87mKHkOqElxr+YxYtaOo6sCZUo/Bcomq1YHLilnpu1oJj+N4wrI3YJ72prgaCeUAYnlm+kdma72mC+stUmo/Br4aIBZVVmoSHlwMmnc89BgA5wk/Ds4vUEsDBBQAAAAIALm8il3cTM25hQAAALIAAAARAAAAd29yZC9kb2N1bWVudC54bWxFzkEOgjAQBdCrNByAIS5cNNhTeAGEkTYynTrTWri9KS7cvL/5+fljtQvPhTBms9MW1dZb53NOFkBnjzRpzwnjTtuThaasPcsKlWVJwjOqhrjSBpdhuAJNIXZurPbBy9EyNaSR3d2jqSwvFFMU1WSPJnxYDvMuWLAfobWacppOf0vwf+m+UEsBAhQAFAAAAAgAubyKXXQknFO/AAAAPgEAABMAAAAAAAAAAAAAAIABAAAAAFtDb250ZW50X1R5cGVzXS54bWxQSwECFAAUAAAACAC5vIpdSx6+94gAAADwAAAACwAAAAAAAAAAAAAAgAHwAAAAX3JlbHMvLnJlbHNQSwECFAAUAAAACAC5vIpd3EzNuYUAAACyAAAAEQAAAAAAAAAAAAAAgAGhAQAAd29yZC9kb2N1bWVudC54bWxQSwUGAAAAAAMAAwC5AAAAVQIAAAAA",
  "base64",
);

function makePdf(content: string) {
  const stream = `BT /F1 12 Tf 40 100 Td (${content}) Tj ET\n`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.5\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  return pdf + "xref\n0 6\n0000000000 65535 f \n" +
    offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

test("compiled CLI extracts PDF and DOCX facts locally and reports malformed files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cortexdb-rich-capture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "report.pdf"), makePdf("The service uses a silver index."));
  writeFileSync(join(dir, "system.docx"), docx);
  writeFileSync(join(dir, "broken.pdf"), "not a PDF");
  const run = spawnSync(process.execPath, [resolve("dist/cli.js"), "capture-file", dir], {
    cwd: dir,
    encoding: "utf8",
    timeout: 25_000,
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.deepEqual(report.read.sort(), ["report.pdf", "system.docx"], JSON.stringify(report.skipped));
  assert.ok(report.candidates.some(({ content }: { content: string }) => content.includes("silver index")));
  assert.ok(report.candidates.some(({ content }: { content: string }) => content.includes("ivory queue")));
  assert.deepEqual(report.skipped.map(({ path }: { path: string }) => path), ["broken.pdf"]);
  assert.equal(existsSync(join(dir, "data")), false);
  const queued = spawnSync(process.execPath, [resolve("dist/cli.js"), "capture-file", "report.pdf", "system.docx",
    "--queue", "--db", "review.db"], { cwd: dir, encoding: "utf8", timeout: 25000 });
  assert.ifError(queued.error);
  assert.equal(queued.status, 0, queued.stderr);
  assert.doesNotMatch(queued.stdout, /silver index|ivory queue/);
  assert.equal(JSON.parse(queued.stdout).review.created, report.candidates.length);
});

test("offline OCR rejects invalid engines, invalid language paths and unavailable local packs", () => {
  const cli = resolve("dist/cli.js");
  const run = (...args: string[]) => spawnSync(process.execPath,
    [cli, "capture-ocr", "tests/fixtures/ocr-bilingual.png", ...args], { encoding: "utf8", timeout: 15000 });
  assert.match(run("--ocr-engine", "unknown").stderr, /native or wasm/);
  assert.match(run("--ocr-engine", "wasm", "--lang", "../eng").stderr, /usage/);
  const missing = run("--ocr-engine", "wasm", "--lang", "missingfixture");
  assert.equal(missing.status, 1);
  const report = JSON.parse(missing.stdout);
  assert.deepEqual(report.candidates, []);
  assert.match(report.skipped[0].reason, /language packages/);
});
