import { lstatSync, watch, type FSWatcher } from "node:fs";
import { relative, resolve } from "node:path";
import { importDocuments, listDocuments, type DocumentImportResult } from "./documents.js";

export interface CaptureScan extends DocumentImportResult {
  removed: string[];
}

/** Snapshot metadata on every scan and run extraction only on new or changed files. */
export function createCaptureScanner(paths: string[], maxFiles: number): () => CaptureScan {
  const options = { paths, maxFiles };
  let previous = new Map<string, string>();
  const label = (path: string) => relative(process.cwd(), path) || path;
  return () => {
    const { files, skipped } = listDocuments(options);
    const current = new Map<string, string>();
    for (const path of files) {
      try {
        const entry = lstatSync(path, { bigint: true });
        if (entry.isFile()) {
          current.set(path, [entry.dev, entry.ino, entry.mtimeNs, entry.ctimeNs, entry.size].join(":"));
        }
      } catch {
        skipped.push({ path, reason: "vanished during scan" });
      }
    }
    const changed = [...current].filter(([path, stamp]) => previous.get(path) !== stamp).map(([path]) => path);
    const result = changed.length ? importDocuments({ ...options, paths: changed }) : {
      read: [], skipped: [], candidates: [],
    };
    // Keep previous metadata for files temporarily hidden by an unreadable directory or the file cap.
    // A deletion is confirmed at the file itself before it can become a removal event.
    const removed: string[] = [];
    for (const [path, stamp] of previous) {
      if (current.has(path)) continue;
      try {
        if (lstatSync(path).isFile()) current.set(path, stamp);
        else removed.push(label(path));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") removed.push(label(path));
        else current.set(path, stamp);
      }
    }
    for (const skip of result.skipped) {
      // Retry transient read failures without repeatedly extracting unchanged binary or oversized files.
      if (/^read failed:|^vanished/.test(skip.reason)) current.delete(resolve(skip.path));
    }
    previous = new Map([...current].slice(0, maxFiles));
    return { ...result, removed, skipped: [...skipped, ...result.skipped] };
  };
}

export function watchCapture(
  paths: string[],
  options: { intervalMs: number; maxFiles: number },
  emit: (scan: CaptureScan) => void,
): () => void {
  const scan = createCaptureScanner(paths, options.maxFiles);
  let previousSkipped = "";
  const publish = (result: CaptureScan, initial = false) => {
    const skipped = JSON.stringify(result.skipped);
    if (initial || result.read.length || result.removed.length || skipped !== previousSkipped) emit(result);
    previousSkipped = skipped;
  };
  publish(scan(), true);
  const reconcile = () => {
    publish(scan());
  };
  let pending: NodeJS.Timeout | undefined;
  const schedule = () => {
    if (pending) return;
    pending = setTimeout(() => {
      pending = undefined;
      reconcile();
    }, 200);
  };
  const watchers: FSWatcher[] = [];
  for (const path of paths) {
    try {
      const info = lstatSync(path);
      if (!info.isDirectory() && !info.isFile()) continue;
      const watcher = watch(path, { recursive: info.isDirectory() }, schedule);
      watcher.on("error", () => watcher.close());
      watchers.push(watcher);
    } catch {
      // Periodic reconciliation also handles absent paths and unsupported watchers.
    }
  }
  const interval = setInterval(reconcile, options.intervalMs);
  return () => {
    clearInterval(interval);
    clearTimeout(pending);
    for (const watcher of watchers) watcher.close();
  };
}
