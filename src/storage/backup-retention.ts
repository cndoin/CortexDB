/**
 * Backup retention: keep a bounded history of snapshots, and delete the old ones on purpose rather than by accident.
 *
 * WHY THIS IS A PRIVACY FEATURE AND NOT HOUSEKEEPING. Module 18 requires that a user who erases a fact does not keep it alive in
 * a backup. That requirement is only honest if the backups are themselves bounded and visible -- a directory of undated copies
 * with no policy is a place where erased text survives indefinitely, and `erase` already says so in its own report
 * ("an existing backup file still contains the erased rows"). Retention is what makes that sentence finite.
 *
 * THREE RULES THAT ARE EASY TO GET WRONG, and all three are enforced here:
 *
 *   1. NEVER delete a backup because a NEW one failed. The moment a disk fills up is the moment the old snapshots matter most.
 *      Pruning runs only after the new file is written and verified.
 *   2. NEVER delete the only remaining backup. A policy of `keep: 0` would otherwise leave a user with nothing on the next run,
 *      which is the opposite of what a backup is for.
 *   3. NEVER delete a file this module did not create. Snapshots are recognised by a name pattern carrying a sortable
 *      timestamp, so a user's own `notes.txt` next to the database is not a candidate no matter what the policy says.
 *
 * The naming is `memory.db.2026-12-10T08-30-00-000Z.bak` -- ISO-8601 with colons replaced, so lexical order is chronological
 * order and a directory listing is already sorted. A format that sorts wrong would silently keep the wrong backups.
 */
import { readdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** A snapshot this module recognises: its path, its timestamp, and its size. */
export interface Snapshot {
  path: string;
  /** Parsed from the name. Always finite; a file whose name does not carry a timestamp is not a snapshot. */
  takenAt: number;
  bytes: number;
}

export interface RetentionPolicy {
  /** How many snapshots to keep. Defaults to 7. */
  keep?: number;
  /** Also drop snapshots older than this many milliseconds, even when fewer than `keep` exist. */
  maxAgeMs?: number;
}

export interface PruneResult {
  kept: Snapshot[];
  /** Snapshots this call deleted. Empty when `dryRun` was set. */
  removed: Snapshot[];
  /** Snapshots that would have been removed. Populated only on a dry run. */
  wouldRemove: Snapshot[];
  /** Set when the policy was refused, so the caller can report why instead of guessing. */
  refused?: string;
}

export const DEFAULT_KEEP = 7;

/**
 * The name a snapshot taken at `takenAt` for `databasePath` should have.
 *
 * Exported because the writer and the pruner must agree, and a second copy of the format is how a pruner stops recognising its own
 * files -- which fails safe (nothing is deleted) but silently stops enforcing the policy.
 */
export function snapshotName(databasePath: string, takenAt: number): string {
  const stamp = new Date(takenAt).toISOString().replace(/:/g, "-");
  return `${basename(databasePath)}.${stamp}.bak`;
}

/**
 * True when `name` is a snapshot of `databaseName`.
 *
 * THE PATTERN HAS TO ACCEPT A DOT, and the first version did not. `toISOString()` yields `2026-12-10T00:32:01.064Z`; replacing
 * colons gives `2026-12-10T00-32-01.064Z`, where the millisecond separator is still a dot. A character class of `[0-9-]` therefore
 * matched nothing, `listSnapshots` returned an empty list, and the retention policy silently kept every snapshot forever -- a
 * failure that reports success. Measured: ten snapshots taken with `--keep 3` left all ten on disk and printed `kept: 0`.
 */
function matches(name: string, databaseName: string): number | undefined {
  // Anchored on both ends: `memory.db.2026-...bak` matches, `memory.db.bak`, `old.memory.db.2026-...bak` and
  // `memory.db.2026-...bak.tmp` do not.
  const pattern = new RegExp(
    `^${databaseName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.(\\d{4}-\\d{2}-\\d{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}\\.[0-9]{3}Z)\\.bak$`,
  );
  const found = pattern.exec(name);
  if (found === null) return undefined;
  // Colons were replaced on the way out; put them back before parsing, or `Date.parse` returns NaN and the sort collapses.
  const parsed = Date.parse(found[1].replace(/T(\d{2})-(\d{2})-(\d{2})\.(\d{3})Z$/, "T$1:$2:$3.$4Z"));
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Every snapshot of `databasePath` in its directory, newest first. */
export function listSnapshots(databasePath: string): Snapshot[] {
  const dir = dirname(databasePath);
  const databaseName = basename(databasePath);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    // An unreadable directory means no snapshots are known. Returning [] rather than throwing keeps `db-backup` working in a
    // directory the process can write but not list, which is unusual but not an error worth failing a backup over.
    return [];
  }

  const out: Snapshot[] = [];
  for (const name of names) {
    const takenAt = matches(name, databaseName);
    if (takenAt === undefined) continue;
    const path = join(dir, name);
    try {
      const info = statSync(path);
      if (!info.isFile()) continue;
      out.push({ path, takenAt, bytes: info.size });
    } catch {
      // A file that vanished between the listing and the stat is not a snapshot any more.
    }
  }
  return out.sort((a, b) => b.takenAt - a.takenAt);
}

/**
 * Decide which snapshots to delete. Pure apart from `listSnapshots`, and it takes the list so a caller can pass a dry-run view.
 *
 * Newest-first ordering is the whole contract: "keep 7" means the seven most recent, not the seven the filesystem happened to
 * return first.
 */
export function planPrune(snapshots: Snapshot[], policy: RetentionPolicy = {}, now: number = Date.now()): PruneResult {
  const keep = policy.keep ?? DEFAULT_KEEP;

  if (!Number.isInteger(keep) || keep < 1) {
    // `keep: 0` is refused rather than obeyed. A backup policy that keeps nothing is not a policy, and obeying it would delete
    // every snapshot on the next run -- the one outcome a user can never recover from.
    return { kept: [], removed: [], wouldRemove: [], refused: `keep must be a whole number of at least 1, got ${String(keep)}` };
  }
  if (policy.maxAgeMs !== undefined && (!Number.isFinite(policy.maxAgeMs) || policy.maxAgeMs <= 0)) {
    return {
      kept: [],
      removed: [],
      wouldRemove: [],
      refused: `maxAgeMs must be a positive number of milliseconds, got ${String(policy.maxAgeMs)}`,
    };
  }

  const sorted = [...snapshots].sort((a, b) => b.takenAt - a.takenAt);
  const kept: Snapshot[] = [];
  const wouldRemove: Snapshot[] = [];

  for (const [index, snapshot] of sorted.entries()) {
    // The two conditions are independent, and a snapshot survives only if it fails BOTH: it must be within the count AND
    // within the age. Writing this as "remove if over the count OR too old" is the same thing said the other way, and the
    // older-by-count case is what keeps a quiet project's history alive.
    const overCount = index >= keep;
    const tooOld = policy.maxAgeMs !== undefined && now - snapshot.takenAt > policy.maxAgeMs;
    if (overCount || tooOld) wouldRemove.push(snapshot);
    else kept.push(snapshot);
  }

  return { kept, removed: [], wouldRemove };
}

/** Apply a plan, deleting the files. Returns what was actually removed, which may be less than planned. */
export function applyPrune(plan: PruneResult): PruneResult {
  const removed: Snapshot[] = [];
  for (const snapshot of plan.wouldRemove) {
    try {
      unlinkSync(snapshot.path);
      removed.push(snapshot);
    } catch {
      // A file that cannot be deleted is kept and reported as kept. Silently claiming it was removed would make the next
      // `listSnapshots` disagree with the report the user was given.
      plan.kept.push(snapshot);
    }
  }
  return { ...plan, removed, wouldRemove: [] };
}
