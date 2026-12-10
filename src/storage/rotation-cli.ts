/**
 * The glue between `db-rotate-key` and `rotateKey`: open the file, find the old key, obtain the new one, run it, report.
 *
 * Kept out of the CLI file because the CLI is where things get shell-quoted and argv-parsed, and this logic needs to be called
 * from a test with no process. The CLI passes flags in; nothing here reads argv.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { mkdirSync } from "node:fs";

import Database from "better-sqlite3";

import { decryptText, KEY_BYTES, isEncrypted, keyFingerprint } from "./encryption.js";
import { resolveEncryption } from "./encryption-policy.js";
import { RotationFailure, rotateKey, type RotationReport } from "./rotation.js";

export interface RotationOutcome {
  ok: boolean;
  dryRun: boolean;
  /** Present when the rotation ran or would have run. */
  report?: RotationReport;
  /** Where the new key was written, when one was generated. */
  newKeyFile?: string;
  /** What the file looks like before anything is written. */
  before: { encrypted: number; plaintext: number; total: number };
  /** Set when the command refused, so the CLI can exit non-zero without guessing. */
  error?: string;
}

/**
 * Rotate the key of the database at `dbPath`.
 *
 * The OLD key comes from the same policy every other command uses (`CORTEXDB_ENCRYPTION_KEY`, `CORTEXDB_KEY_FILE`, or the
 * generated key file beside the database), so a user does not have to remember a different rule for this one command. The NEW key
 * is explicit: `--new-key-file <path>` uses that file, and otherwise a key is generated.
 *
 * A dry run counts what would change and touches nothing. That matters because rotation is the one operation in this engine that
 * rewrites every fact, and a user deciding whether to run it should be able to see the numbers first.
 */
export async function openDatabaseForRotation(
  dbPath: string,
  options: { newKeyFile?: string; dryRun?: boolean; env?: Record<string, string | undefined> } = {},
): Promise<RotationOutcome> {
  const env = options.env ?? process.env;

  // ---- the old key -------------------------------------------------------------------------------------------------
  const current = resolveEncryption(dbPath, { env });
  if (current.key === undefined) {
    return {
      ok: false,
      dryRun: options.dryRun === true,
      before: countCopies(dbPath),
      error:
        "no encryption is configured for this database, so there is no key to rotate. Rotating is only meaningful for an " +
        "encrypted database; to encrypt a plaintext one, run any command with --encrypt.",
    };
  }

  const db = new Database(dbPath);
  try {
    const before = countPlaintext(db, dbPath);

    // ---- the new key -----------------------------------------------------------------------------------------------
    //
    // Generated rather than derived from the old one: a new key that is a function of the old key inherits any weakness the old
    // one has, and the whole point of rotating is to stop depending on it.
    let newKey: Buffer;
    let newKeyFile: string | undefined;
    if (options.newKeyFile !== undefined) {
      if (!existsSync(options.newKeyFile)) {
        return {
          ok: false,
          dryRun: options.dryRun === true,
          before,
          error: `--new-key-file ${options.newKeyFile} does not exist. Point it at an existing 32-byte key, or omit it to generate one.`,
        };
      }
      const raw = readFileSync(options.newKeyFile);
      if (raw.length !== KEY_BYTES) {
        return {
          ok: false,
          dryRun: options.dryRun === true,
          before,
          error: `--new-key-file holds ${raw.length} bytes; a key must be exactly ${KEY_BYTES}.`,
        };
      }
      newKey = raw;
      newKeyFile = resolve(options.newKeyFile);
    } else {
      newKey = randomBytes(KEY_BYTES);
      // Written beside the database, not into the default key directory: the file it protects is here, and a key somewhere else
      // is a key the user will not find when they need it.
      newKeyFile = resolve(dirname(dbPath), `${dbPath.split(/[\\/]/).pop() ?? "memory"}.rotated.key`);
      if (options.dryRun !== true) {
        mkdirSync(dirname(newKeyFile), { recursive: true, mode: 0o700 });
        writeFileSync(newKeyFile, newKey, { mode: 0o600 });
      }
    }

    if (options.dryRun === true) {
      // Verify the old key can read everything, because that is the check most likely to fail and a dry run that skips it tells
      // the user nothing they could not already guess.
      const unreadable = countUnreadable(db, current.key);
      return {
        ok: unreadable === 0,
        dryRun: true,
        before,
        newKeyFile,
        error:
          unreadable === 0
            ? undefined
            : `${unreadable} row(s) cannot be decrypted with the configured key, so rotation would refuse. Nothing was written.`,
        report:
          unreadable === 0
            ? {
                reencrypted: before.encrypted,
                sealed: before.plaintext,
                from: keyFingerprint(current.key).slice(0, 12),
                to: keyFingerprint(newKey).slice(0, 12),
              }
            : undefined,
      };
    }

    const report = rotateKey(db, current.key, newKey);
    return { ok: true, dryRun: false, report, newKeyFile, before };
  } catch (error) {
    if (error instanceof RotationFailure) {
      return {
        ok: false,
        dryRun: options.dryRun === true,
        before: countCopies(dbPath),
        error: error.message,
      };
    }
    throw error;
  } finally {
    db.close();
  }
}

function countPlaintext(db: Database.Database, dbPath: string): { encrypted: number; plaintext: number; total: number } {
  const rows = db.prepare("SELECT content FROM memory_nodes").all() as { content: string }[];
  let encrypted = 0;
  let plaintext = 0;
  for (const row of rows) {
    if (isEncrypted(row.content)) encrypted++;
    else plaintext++;
  }
  // `dbPath` is accepted so a caller cannot accidentally pass a different database's counts; the value is unused today and the
  // signature is deliberately not trimmed, because the next caller will want it.
  void dbPath;
  return { encrypted, plaintext, total: rows.length };
}

function countCopies(dbPath: string): { encrypted: number; plaintext: number; total: number } {
  const db = new Database(dbPath);
  try {
    return countPlaintext(db, dbPath);
  } finally {
    db.close();
  }
}

function countUnreadable(db: Database.Database, key: Buffer): number {
  const rows = db.prepare("SELECT content FROM memory_nodes").all() as { content: string }[];
  let bad = 0;
  for (const row of rows) {
    if (!isEncrypted(row.content)) continue;
    try {
      decryptText(row.content, key);
    } catch {
      bad++;
    }
  }
  return bad;
}
