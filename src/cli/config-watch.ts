import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { readBoundedFile } from "../ingest/bounded-file.js";

type Snapshot = { status: "missing" | "unreadable" } | { status: "present"; digest: string };

function observe(path: string): Snapshot {
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return { status: "missing" };
    const content = readBoundedFile(path, 4 * 1024 * 1024, "Configuration exceeded the 4 MiB scan limit.");
    return { status: "present", digest: createHash("sha256").update(content).digest("hex") };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { status: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable" };
  }
}

export function configChangeScanner(paths: string[]) {
  const watched = [...new Set(paths.map((path) => resolve(path)))];
  const prior = new Map<string, Snapshot>();
  return () => {
    const at = new Date().toISOString();
    const events: { at: string; path: string; status: Snapshot["status"]; event: "baseline" | "modified" | "status_changed" }[] = [];
    for (const path of watched) {
      const previous = prior.get(path);
      const current = observe(path);
      prior.set(path, current);
      if (!previous) {
        events.push({ at, path, status: current.status, event: "baseline" });
      } else if (previous.status !== current.status) {
        events.push({ at, path, status: current.status, event: "status_changed" });
      } else if (previous.status === "present" && current.status === "present" && previous.digest !== current.digest) {
        events.push({ at, path, status: current.status, event: "modified" });
      }
    }
    return events;
  };
}
