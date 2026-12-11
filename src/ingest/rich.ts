import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { extractFileCandidates, importDocuments, isRichDocument, listDocuments, type DocumentImportResult } from "./documents.js";

const maxRichBytes = 10 * 1024 * 1024;
const parseTimeoutMs = 10_000;

type RichResult = { text: string } | { error: string };

async function readRichText(path: string): Promise<string> {
  const entry = lstatSync(path);
  if (!entry.isFile()) throw new Error("not a regular file");
  if (entry.size > maxRichBytes) throw new Error("exceeds the 10 MiB rich document cap");
  const data = readFileSync(path);
  if (data.byteLength > maxRichBytes) throw new Error("exceeds the 10 MiB rich document cap");
  const worker = new Worker(new URL("./rich-worker.js", import.meta.url), {
    workerData: { format: extname(path).toLowerCase(), data },
    resourceLimits: { maxOldGenerationSizeMb: 160 },
    stdout: true,
    stderr: true,
  });
  worker.stdout.resume();
  worker.stderr.resume();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("document parsing timed out")), parseTimeoutMs);
      worker.once("message", (result: RichResult) => {
        if ("error" in result) reject(new Error(result.error));
        else resolve(result.text);
      });
      worker.once("error", reject);
      worker.once("exit", () => reject(new Error("document parser exited without a result")));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

/** The local CLI can opt in to binary document parsing. Server-side imports keep the text-only path. */
export async function captureFiles(paths: string[]): Promise<DocumentImportResult> {
  const now = Date.now();
  // On macOS the shell and a caller can name the same directory through /private/var and /var.
  // Canonicalize ancestors so labels stay relative, leaving the final component for the walker to check for symlinks.
  const roots = paths.map((path) => {
    const absolute = resolve(path);
    try {
      return join(realpathSync(dirname(absolute)), basename(absolute));
    } catch {
      return absolute;
    }
  });
  const { files, skipped } = listDocuments({ paths: roots, includeRich: true, maxFiles: 100 });
  const textFiles = files.filter((path) => !isRichDocument(path));
  const report = textFiles.length ? importDocuments({ paths: textFiles, now }) : { read: [], skipped: [], candidates: [] };
  report.skipped.push(...skipped);
  for (const path of files.filter(isRichDocument)) {
    const label = relative(process.cwd(), path) || path;
    try {
      const text = await readRichText(path);
      if (!text.trim()) {
        report.skipped.push({ path: label, reason: "no readable text layer" });
        continue;
      }
      report.read.push(label);
      report.candidates.push(...extractFileCandidates(text, label, now));
    } catch (error) {
      report.skipped.push({ path: label, reason: error instanceof Error ? error.message : "document parsing failed" });
    }
  }
  report.candidates.sort((a, b) => b.confidence - a.confidence || a.content.localeCompare(b.content));
  return report;
}
