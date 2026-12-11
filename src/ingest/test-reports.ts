import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { relative } from "node:path";
import { DOMParser, type Element } from "@xmldom/xmldom";
import type { CapturedCandidate } from "../engine/learning.js";
import { screenForStorage } from "../engine/redact.js";
import { resolveCapturePath } from "./documents.js";

const byteLimit = 4 * 1024 * 1024;
const failureCandidateLimit = 100;

type Outcome = "passed" | "failed" | "errors" | "skipped";
type Report = Record<Outcome, number> & { path: string; tests: number };

function readJUnit(path: string): string {
  if (!lstatSync(path).isFile()) throw new Error("expected a regular file");
  const handle = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(handle).isFile()) throw new Error("expected a regular file");
    const buffer = Buffer.alloc(byteLimit + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = readSync(handle, buffer, size, buffer.length - size, null);
      if (read === 0) break;
      size += read;
    }
    if (size > byteLimit) throw new Error("test report exceeds 4 MiB");
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
  } finally {
    closeSync(handle);
  }
}

function testOutcome(testcase: Element): Outcome {
  const markers = new Set<string>();
  for (let child = testcase.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1) markers.add((child as Element).localName ?? child.nodeName);
  }
  if (markers.has("error")) return "errors";
  if (markers.has("failure")) return "failed";
  if (markers.has("skipped")) return "skipped";
  return "passed";
}

export function captureTestReports(paths: string[], now = Date.now()) {
  const reports: Report[] = [];
  const skipped: { path: string; reason: string }[] = [];
  const candidates: CapturedCandidate[] = [];
  const seen = new Set<string>();
  const captured_at = new Date(now).toISOString();
  let failures = 0;
  let omitted = 0;

  function addCandidate(content: string, provenance: string, detail = false) {
    const digest = createHash("sha256").update(content).digest("hex");
    if (seen.has(digest)) return;
    if (detail && failures >= failureCandidateLimit) {
      omitted++;
      return;
    }
    if (detail) failures++;
    seen.add(digest);
    candidates.push({
      id: `cand_${digest.slice(0, 16)}`,
      content,
      provenance,
      confidence: 0.5,
      because: "explicit outcome in a local JUnit report",
      state: "candidate",
      established_by: [],
      digest,
      captured_at,
    });
  }

  for (const path of new Set(paths.map(resolveCapturePath))) {
    const label = relative(process.cwd(), path) || path;
    try {
      const text = readJUnit(path);
      const parser = new DOMParser({ onError: () => { throw new Error("invalid JUnit XML"); } });
      const doc = (() => {
        try {
          return parser.parseFromString(text, "application/xml");
        } catch {
          throw new Error("invalid JUnit XML");
        }
      })();
      if (doc.doctype) throw new Error("DTD declarations are not supported");
      if (!doc.documentElement || !["testsuites", "testsuite"].includes(doc.documentElement.localName ?? doc.documentElement.nodeName)) {
        throw new Error("expected JUnit testsuite or testsuites");
      }
      const rows = doc.documentElement.getElementsByTagNameNS("*", "testcase");
      if (rows.length === 0) throw new Error("report contains no test cases");

      const report: Report = { path: label, tests: rows.length, passed: 0, failed: 0, errors: 0, skipped: 0 };
      for (let index = 0; index < rows.length; index++) {
        const testcase = rows.item(index)!;
        const outcome = testOutcome(testcase);
        report[outcome]++;
        if (outcome !== "failed" && outcome !== "errors") continue;
        const name = [testcase.getAttribute("classname"), testcase.getAttribute("name")]
          .filter(Boolean).join(" / ").replace(/\s+/g, " ").trim();
        const screened = screenForStorage(name);
        if (!screened.refuse && screened.content) {
          const status = outcome === "failed" ? "failed" : "reported an error";
          const line = testcase.lineNumber;
          addCandidate(`Test ${screened.content.slice(0, 300)} ${status} in this JUnit report.`, line ? `${label}:${line}` : label, true);
        }
      }
      reports.push(report);
      addCandidate(
        `JUnit report listed ${report.tests} test cases (${report.passed} passed, ${report.failed} failed, ${report.errors} errors, ${report.skipped} skipped).`,
        label,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : "could not read the test report";
      const code = (error as NodeJS.ErrnoException).code;
      skipped.push({ path: label, reason: code ? `could not read the test report (${code})` : reason.slice(0, 200) });
    }
  }
  return { reports, skipped, candidates, omitted_failure_candidates: omitted };
}
