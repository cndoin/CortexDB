import { lstatSync, watch, type FSWatcher } from "node:fs";
import { relative, resolve } from "node:path";
import { importDocuments, listDocuments, type DocumentImportResult } from "./documents.js";

export interface CaptureScan extends DocumentImportResult {
  removed: string[];
}

/** Snapshot metadata on every scan and run extraction only on new or changed files. */
export function createCaptureScanner(
  paths: string[],
  maxFiles: number,
  checkpoint?: { files: ReadonlyMap<string, string>; excludedPaths: string[] },
) {
  const options = { paths, maxFiles, excludedPaths: checkpoint?.excludedPaths };
  let previous = new Map(checkpoint?.files);
  const label = (path: string) => relative(process.cwd(), path) || path;

  const scan = (): CaptureScan => {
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
    // Verify each apparent removal because an unreadable directory or the scan cap can hide existing files.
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
      if (!/^read failed:|^vanished/.test(skip.reason)) continue;
      const path = resolve(skip.path);
      const stamp = previous.get(path);
      if (stamp === undefined) current.delete(path);
      else current.set(path, stamp);
    }
    previous = new Map([...current].slice(0, maxFiles));
    return { ...result, removed, skipped: [...skipped, ...result.skipped] };
  };
  return Object.assign(scan, { snapshot: (): ReadonlyMap<string, string> => previous });
}

export async function watchCapture(
  paths: string[],
  intervalMs: number,
  signal: AbortSignal,
  cycle: (initial: boolean) => Promise<void>,
  options: { directories?: boolean } = {},
): Promise<void> {
  await cycle(true);
  if (signal.aborted) return;

  await new Promise<void>((resolve, reject) => {
    const watchers: FSWatcher[] = [];
    let pending: NodeJS.Timeout | undefined;
    let active: Promise<void> | undefined;
    let stopped = false;

    function stop() {
      stopped = true;
      clearTimeout(pending);
      clearInterval(interval);
      signal.removeEventListener("abort", stop);
      for (const watcher of watchers) watcher.close();
      if (!active) resolve();
    }

    function reconcile() {
      if (stopped || active) return;
      active = cycle(false);
      void active.then(() => {
        active = undefined;
        if (stopped) resolve();
      }, (error: unknown) => {
        reject(error);
        stop();
      });
    }

    const schedule = () => {
      if (pending) return;
      pending = setTimeout(() => {
        pending = undefined;
        reconcile();
      }, 200);
    };
    for (const path of paths) {
      try {
        const info = lstatSync(path);
        const recursive = options.directories !== false && info.isDirectory();
        if (!recursive && !info.isFile()) continue;
        const watcher = watch(path, { recursive }, schedule);
        watcher.on("error", () => watcher.close());
        watchers.push(watcher);
      } catch {
        // Periodic reconciliation also handles absent paths and unsupported watchers.
      }
    }
    const interval = setInterval(reconcile, intervalMs);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
}
