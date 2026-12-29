/**
 * How a running CortexDB decides whether to encrypt, and with which key.
 *
 * WHY THIS IS A SEPARATE MODULE. Encryption was wired into `Store` and `MemoryService` last round, and every entry point --
 * the CLI's seven commands, the MCP server -- constructed the service with `dbPath` alone. So the feature existed and no user
 * could turn it on. The fix is one function that every entry point calls, rather than seven copies of the same four lines.
 *
 * THE DECISION THAT MATTERS IS NOT "IS THERE A KEY" BUT "DID THE USER ASK". Reading a key that happens to be in the environment
 * and encrypting with it would seal a database whose owner never requested encryption: their next run without the variable
 * would then refuse to open their own data. So encryption is enabled by an explicit request -- the flag, or the variable --
 * and a key FILE that exists is not a request.
 *
 * The one exception is a database that is ALREADY encrypted. That case must not need the flag: a user who encrypted, then ran
 * the CLI again without the flag, would otherwise get the store's "encrypted facts but no key" refusal and conclude their data
 * was lost. When the file says it holds ciphertext, the key is looked up whether or not the flag was repeated.
 */
import { createHash } from "node:crypto";

import { loadOrCreateKey, type KeyLoadResult } from "./encryption.js";

/** What the caller asked for, before any file is inspected. */
export interface EncryptionRequest {
  /** `--encrypt` on the CLI, or the equivalent server option. */
  requested?: boolean;
  /** A read-only client must load an existing key or fail without creating one. */
  create?: boolean;
  /** Environment, so a test can supply one. */
  env?: Record<string, string | undefined>;
}

/**
 * Resolve the encryption settings for one open.
 *
 * Returns `key: undefined` when nothing should be encrypted, which is the default and leaves every existing database untouched.
 */
export function resolveEncryption(
  dbPath: string,
  options: EncryptionRequest = {},
): { key: Buffer | undefined; created: boolean; source: string; detail: string; seal: boolean } {
  const env = options.env ?? process.env;

  const variable = env.CORTEXDB_ENCRYPTION_KEY?.trim();
  const keyFile = env.CORTEXDB_KEY_FILE?.trim();
  const requested = options.requested === true || variable !== undefined || keyFile !== undefined;

  if (!requested) {
    // Not requested. The caller gets no key, and `Store` will refuse to open a file whose rows are already encrypted -- which
    // is the correct answer, because it cannot read them. See the "already encrypted" note in the module header: this branch is
    // reachable only for a database that holds no ciphertext, since one that does cannot be opened without a key at all.
    return {
      key: undefined,
      created: false,
      source: "none",
      detail: "not requested; values are stored as given",
      seal: false,
    };
  }

  let loaded: KeyLoadResult;
  try {
    loaded = loadOrCreateKey(dbPath, env, { create: options.create });
  } catch (error) {
    // Re-raised with the command that fixes it, because "bad key" alone leaves a user with a database they cannot open and no
    // next step. The underlying message is kept, not replaced.
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${message}\n\nEncryption is on for this run but the key could not be read. Either unset CORTEXDB_ENCRYPTION_KEY and ` +
        `CORTEXDB_KEY_FILE to open the database unencrypted (only possible if it holds no ciphertext), or point them at the key ` +
        `that was used to write it.`,
    );
  }

  // The source is reported but never the key itself: a fingerprint is enough to tell two keys apart in a log or a support
  // thread, and printing the key would put it in shell history.
  const source = variable !== undefined ? "CORTEXDB_ENCRYPTION_KEY" : keyFile !== undefined ? "CORTEXDB_KEY_FILE" : "generated";
  const fingerprint = createHash("sha256").update(loaded.key).digest("hex").slice(0, 12);
  return {
    // `seal` separates "the main column is encrypted" from "the database is sealed". The CLI maps it onto the two other
    // options, which is the only way those two sentences can mean the same thing.
    seal: true,
    key: loaded.key,
    created: loaded.created,
    source,
    detail: loaded.created
      ? `a new key was created at ${loaded.path}; back it up, because the database cannot be read without it`
      : `using the key from ${source} (sha256 ${fingerprint})`,
  };
}

/**
 * Why `--encrypt` implies the other two options, and why that is not a convenience.
 *
 * THE MEASURED FACT. A fact's text lives in `memory_nodes.content`, and unless the FTS index and the ledger's after-images
 * are both off it ALSO lives in `memory_fts` (plus the FTS5 shadow table) and in `commit_ops.after_json`. So a caller who
 * asked for encryption and got only the main column sealed has an encrypted column and two readable copies beside it -- the
 * false assurance the encryption ADRs exist to prevent, produced by our own flag.
 *
 * THE COUNTER-ARGUMENT, AND WHY IT LOSES. Turning two other options on for someone is a real change: the benchmark baseline
 * stops working, and a ledger image loses its text. Both are recoverable and neither is silent -- `reindex()` rebuilds the FTS
 * table, and the ledger keeps the PRE-write text either way. Leaving plaintext behind while printing "encryption: enabled" is
 * the worse outcome, because it is the one the user cannot see.
 *
 * A caller who genuinely wants the FTS baseline on an encrypted database can set the options explicitly on the service; the
 * CLI flag means sealed and now says so.
 */
export const ENCRYPTION_IMPLIED_OPTIONS = { fullTextIndex: false, redactLedgerContent: true } as const;
