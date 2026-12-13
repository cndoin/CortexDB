// Offline test using a raster-only bilingual document, with no text layer.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { MemoryService } from "../dist/storage/service.js";
import { listCandidates } from "../dist/storage/candidate-review.js";

const image = resolve("tests/fixtures/ocr-bilingual.png");
async function scanPdf() {
  const { default: sharp } = await import("sharp");
  const { data, info } = await sharp(image).greyscale().raw().toBuffer({ resolveWithObject: true });
  const raster = deflateSync(data);
  const stream = "q 800 0 0 160 0 0 cm /Scan Do Q\n";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 800 160] /Resources << /XObject << /Scan 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
    `<< /Type /XObject /Subtype /Image /Width ${info.width} /Height ${info.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${raster.length} >>\nstream\n${raster.toString("latin1")}\nendstream`,
  ];
  let pdf = "%PDF-1.5\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, "0") + " 00000 n \n";
  });
  const xref = pdf.length;
  return Buffer.from(pdf + "xref\n0 6\n0000000000 65535 f \n" + offsets.join("") +
    `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, "latin1");
}

const dir = mkdtempSync(join(tmpdir(), "cortex-live-ocr-"));
try {
  const inputs = [image];
  if (!process.argv.includes("--image-only")) {
    const pdf = join(dir, "scan.pdf");
    writeFileSync(pdf, await scanPdf());
    inputs.push(pdf);
  }
  for (const input of inputs) {
    const dbPath = join(dir, input === image ? "image.db" : "pdf.db");
    const args = ["dist/cli.js", "capture-ocr", input, "--ocr-engine", "wasm", "--lang", "eng+chi_sim",
      "--queue", "--db", dbPath];
    const result = JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8", timeout: 60000 }));
    assert.equal(result.review.created, 2);
    const service = new MemoryService({ dbPath });
    try {
      const { entries } = listCandidates(service, "pending", "", 10);
      assert.equal(entries.length, 2);
      assert.ok(entries.some(entry => entry.content.endsWith("The index uses SQLite.")));
      assert.ok(entries.some(entry => entry.content.endsWith("项目决定使用本地数据库。")));
      if (input !== image) assert.ok(entries.every(entry => entry.provenance.endsWith("#page=1")));
      assert.equal(service.allNodesAsNodes().length, 0);
    } finally {
      service.close();
    }
    console.log("Verified English and Chinese OCR, provenance and pending-only storage for", input === image ? "PNG" : "PDF");
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
