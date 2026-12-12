import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, relative } from "node:path";
import { readBoundedFile } from "./bounded-file.js";
import { extractFileCandidates, resolveCapturePath, type DocumentImportResult } from "./documents.js";

const maxBytes = 10 * 1024 * 1024;
const maxPages = 12;
const imageFormats = new Set([".png", ".jpg", ".jpeg", ".bmp"]);
export const OCR_LANGUAGE = /^[a-z][a-z0-9_]*(?:\+[a-z][a-z0-9_]*){0,3}$/i;

function run(tool: "tesseract" | "pdftoppm", args: string[], input: Buffer): Buffer {
  const result = spawnSync(tool, args, {
    input, timeout: 20_000, maxBuffer: 1024 * 1024, windowsHide: true, shell: false,
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new Error(`${tool} was not found on PATH`);
    if (code === "ETIMEDOUT") throw new Error(`${tool} timed out`);
    throw new Error(`${tool} did not finish`);
  }
  if (result.status !== 0) {
    throw new Error(tool === "tesseract"
      ? "Tesseract failed to read the image. Check the requested language data and image format."
      : "Poppler failed to render the PDF.");
  }
  return result.stdout;
}

function readOcr(input: Buffer, language: string): string {
  return run("tesseract", ["stdin", "stdout", "-l", language], input).toString("utf8");
}

function readPdf(input: Buffer, language: string): { text: string; page: number }[] {
  const directory = mkdtempSync(join(tmpdir(), "cortexdb-ocr-"));
  try {
    run("pdftoppm", [
      "-f", "1", "-l", String(maxPages + 1), "-scale-to", "2400", "-gray", "-png",
      "-", join(directory, "page"),
    ], input);
    const files = readdirSync(directory).map((name) => ({
      name, page: Number(/^page-(\d+)\.png$/i.exec(name)?.[1]),
    })).filter(({ page }) => Number.isInteger(page)).sort((a, b) => a.page - b.page);
    if (!files.length) throw new Error("PDF produced no pages");
    if (files.length > maxPages) throw new Error(`PDF has more than ${maxPages} OCR pages; split it before importing`);
    return files.map(({ name, page }) => ({ page, text: readOcr(readFileSync(join(directory, name)), language) }));
  } finally {
    for (const name of readdirSync(directory)) unlinkSync(join(directory, name));
    rmdirSync(directory);
  }
}

export function captureOcr(paths: string[], language: string, now = Date.now()): DocumentImportResult {
  const result: DocumentImportResult = { read: [], skipped: [], candidates: [] };
  const seen = new Set<string>();
  for (const path of new Set(paths.map(resolveCapturePath))) {
    const label = relative(process.cwd(), path) || path;
    try {
      const format = extname(path).toLowerCase();
      if (!(imageFormats.has(format) || format === ".pdf")) throw new Error("expected a PNG, JPEG, BMP or PDF file");
      const input = readBoundedFile(path, maxBytes, "file exceeds the 10 MiB OCR cap");
      const pages = format === ".pdf" ? readPdf(input, language) : [{ text: readOcr(input, language), page: 1 }];
      if (!pages.some(({ text }) => text.trim())) throw new Error("OCR found no text");
      result.read.push(label);
      for (const { page, text } of pages) {
        const source = format === ".pdf" ? `${label}#page=${page}` : label;
        result.candidates.push(...extractFileCandidates(text, source, now, undefined, seen).map((candidate) => ({
          ...candidate,
          confidence: Math.min(candidate.confidence, 0.5),
          because: `${candidate.because}; local OCR transcription`,
        })));
      }
    } catch (error) {
      result.skipped.push({ path: label, reason: error instanceof Error ? error.message : "OCR failed" });
    }
  }
  return result;
}
