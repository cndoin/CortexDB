/**
 * Safe conflict-free remote snapshot pull (module 18).
 *
 * Previews a three-way merge against a remote encrypted snapshot and applies it
 * automatically ONLY when `unresolved.length === 0` — i.e. zero content/policy
 * conflicts and zero unconfirmed remote privacy erasures (`erase:<id>`).
 * Any conflict or remote erasure stops without writing and returns the merge
 * receipt so a human can review and confirm via `mergeSnapshots`.
 */

import { mergeSnapshots } from "./sync-merge-command.js";

export interface PullSyncOptions {
  base: string;
  remote: string;
  database: string;
  directory: string;
  key: Buffer;
  output: string;
}

export interface PullSyncResult {
  applied: boolean;
  output?: string;
  receipt: string;
  unresolved: string[];
  reason?: string;
}

export async function pullSyncSnapshot(options: PullSyncOptions): Promise<PullSyncResult> {
  const preview = await mergeSnapshots({
    base: options.base,
    remote: options.remote,
    database: options.database,
    directory: options.directory,
    key: options.key,
  });

  if (preview.unresolved.length > 0) {
    return {
      applied: false,
      receipt: preview.receipt,
      unresolved: preview.unresolved,
      reason: "Remote snapshot requires manual review for conflicts or privacy erasures.",
    };
  }

  await mergeSnapshots({
    base: options.base,
    remote: options.remote,
    database: options.database,
    directory: options.directory,
    key: options.key,
    output: options.output,
    receipt: preview.receipt,
  });

  return {
    applied: true,
    output: options.output,
    receipt: preview.receipt,
    unresolved: [],
  };
}
