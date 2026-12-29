/**
 * Encryption at rest for the memory database, with an explicit and testable key lifecycle.
 *
 * WHY SQLCIPHER IS NOT USED, AND WHAT IS INSTEAD.
 *
 * Encrypting a SQLite FILE needs either a cipher-enabled SQLite build (SQLCipher) or filesystem-level encryption. This project
 * ships `better-sqlite3`, whose bundled SQLite has no cipher. Rather than pretend, this module encrypts at the APPLICATION layer
 * for the values most worth protecting, and states plainly what it does not cover (see COVERAGE below).
 *
 * WHAT IS ENCRYPTED. The text of a memory, and the text of each of its versions. That is the user's own words -- the thing a
 * breach actually exposes. Keys, ordering, timestamps and edge structure are NOT encrypted, because the ranking depends on them
 * being queryable; encrypting them would mean decrypting on every candidate, which is a different design with a different cost.
 *
 * COVERAGE, stated so it can be checked rather than assumed:
 *   encrypted    content, and content in the version history
 *   metadata     ids, timestamps, memory_type, source, topic, guards and edges remain readable
 *
 * The embedding cache has its own authenticated binary format in embedding-encryption.ts.
 *
 * THE KEY LIFECYCLE, which is the part that usually goes wrong:
 *   - 32 random bytes per database, generated on first use.
 *   - Stored in a separate file with mode 0600 where the OS supports it, never beside the ciphertext in the same directory by
 *     default. An env var can supply the key instead, for deployments that manage secrets properly.
 *   - Ciphertext includes its format version. Rotation rewrites current values and encrypted history in one transaction.
 *   - AES-256-GCM with a random 12-byte IV per value, which authenticates the ciphertext: a tampered value fails to decrypt
 *     rather than decrypting to garbage that then ranks.
 *
 * WHY GCM AND NOT CBC. CBC would let an attacker flip ciphertext bytes and get a predictable change in the plaintext, which for
 * a memory engine means an attacker who can write to the file can rewrite a fact. GCM detects it. The tag is checked by
 * `decipher.final()` throwing.
 *
 * WHAT THIS MODULE REFUSES TO DO. It will not silently fall back to plaintext when the key is missing or a value fails to
 * authenticate. A decryption failure raises. A missing key with encrypted rows present raises. Both are the failure a user must
 * see, because the alternative is serving corrupt or unreadable memory as if it were fine.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

// Resolve profile paths only at runtime. A literal path.join(homedir(), …)
// causes Next's dependency tracer to inventory the build user's private files.
function runtimeHome() { return homedir(); }

/** Ciphertext format version. Bumping this is how a key rotation or algorithm change is staged. */
export const ENCRYPTION_VERSION = 1;

const ALGORITHM = "aes-256-gcm";
/** A key is 32 bytes; exported so callers can state the requirement without repeating the number. */
export const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Prefix that marks a value as encrypted. Chosen so it cannot collide with plausible plaintext. */
const PREFIX = "cdbe1:";

export type EncryptionError =
  | { kind: "missing-key"; detail: string }
  | { kind: "bad-key"; detail: string }
  | { kind: "authentication-failed"; detail: string }
  | { kind: "unsupported-version"; detail: string };

export class EncryptionFailure extends Error {
  readonly error: EncryptionError;
  constructor(error: EncryptionError) {
    super(`${error.kind}: ${error.detail}`);
    this.name = "EncryptionFailure";
    this.error = error;
  }
}

/**
 * Where the key lives when the caller does not supply one. Deliberately NOT the database directory.
 *
 * Takes the env explicitly rather than reading `process.env` directly. The first version read the global and quietly ignored the
 * injected map, which made the `env` parameter look injectable while the key path came from the real environment -- two tests
 * failed because of it, and the failure was in this function, not in them.
 */
export function defaultKeyPath(dbPath: string, env: Record<string, string | undefined> = process.env): string {
  if (env.CORTEXDB_KEY_FILE) return resolve(env.CORTEXDB_KEY_FILE);
  // A sibling directory of the database's, so that copying the database alone does not copy the key.
  const base = env.CORTEXDB_HOME ? resolve(env.CORTEXDB_HOME) : join(runtimeHome(), ".cortexdb");
  const stem = resolve(dbPath).replace(/[^a-zA-Z0-9]+/g, "_").slice(-80);
  return join(base, "keys", `${stem}.key`);
}

function keyFromEnv(env: Record<string, string | undefined>): Buffer | undefined {
  const raw = env.CORTEXDB_ENCRYPTION_KEY;
  if (!raw) return undefined;
  // Hex, because a 32-byte key cannot be a readable passphrase and must not be guessed at. Refuse anything else rather than
  // hashing a guess into a key: a passphrase-derived key with no KDF parameters is worse than no encryption at all.
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new EncryptionFailure({
      kind: "bad-key",
      detail: "CORTEXDB_ENCRYPTION_KEY must be 64 hex characters (32 bytes), not a passphrase",
    });
  }
  return Buffer.from(raw, "hex");
}

/**
 * Load the key, creating one on first use. Returns the key and whether it was created, so the caller can tell the user where it
 * is -- a key the user cannot find is a database they cannot recover, and that must not be a silent surprise.
 */
/** What `loadOrCreateKey` produced, and enough for a caller to tell the user where the key is. */
export interface KeyLoadResult {
  key: Buffer;
  /** True when this call created the key file, which the caller must report: an unrecoverable key is a lost database. */
  created: boolean;
  /** Where the key lives. Empty when it came from the environment rather than a file. */
  path: string;
}

export function loadOrCreateKey(
  dbPath: string,
  env: Record<string, string | undefined> = process.env,
  options: { create?: boolean } = {},
): KeyLoadResult {
  const fromEnv = keyFromEnv(env);
  if (fromEnv) return { key: fromEnv, created: false, path: "" };

  const path = defaultKeyPath(dbPath, env);
  const readKey = (): KeyLoadResult => {
    const bytes = readFileSync(path);
    if (bytes.length !== KEY_BYTES) {
      throw new EncryptionFailure({
        kind: "bad-key",
        detail: `key file ${path} is ${bytes.length} bytes, expected ${KEY_BYTES}; refusing to use a truncated key`,
      });
    }
    return { key: bytes, created: false, path };
  };
  if (options.create === false || existsSync(path)) return readKey();

  const key = randomBytes(KEY_BYTES);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomBytes(12).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, key, { flag: "wx", mode: 0o600, flush: true });
    try {
      linkSync(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return readKey();
      throw error;
    }
  } finally {
    rmSync(temporary, { force: true });
  }
  return { key, created: true, path };
}

/** True when a stored value carries the encryption prefix. */
export function isEncrypted(value: string): boolean {
  return value.startsWith(PREFIX);
}

export function encryptText(plaintext: string, key: Buffer): string {
  if (key.length !== KEY_BYTES) {
    throw new EncryptionFailure({ kind: "bad-key", detail: `key is ${key.length} bytes, expected ${KEY_BYTES}` });
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${ENCRYPTION_VERSION}:${Buffer.concat([iv, tag, body]).toString("base64")}`;
}

/**
 * Decrypt a stored value. A value without the prefix is returned unchanged, so a database that was partially migrated, or never
 * encrypted, still reads -- but a value WITH the prefix that fails to authenticate raises rather than returning the ciphertext.
 */
export function decryptText(stored: string, key: Buffer): string {
  if (!isEncrypted(stored)) return stored;

  const rest = stored.slice(PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon < 0) {
    throw new EncryptionFailure({ kind: "unsupported-version", detail: "ciphertext has no version separator" });
  }
  const version = Number(rest.slice(0, colon));
  if (!Number.isInteger(version)) {
    throw new EncryptionFailure({ kind: "unsupported-version", detail: `unparseable version ${rest.slice(0, colon)}` });
  }
  if (version > ENCRYPTION_VERSION) {
    throw new EncryptionFailure({
      kind: "unsupported-version",
      detail: `ciphertext version ${version} is newer than this build understands (${ENCRYPTION_VERSION})`,
    });
  }

  const packed = Buffer.from(rest.slice(colon + 1), "base64");
  if (packed.length < IV_BYTES + TAG_BYTES) {
    throw new EncryptionFailure({ kind: "authentication-failed", detail: `ciphertext is ${packed.length} bytes, too short` });
  }
  const iv = packed.subarray(0, IV_BYTES);
  const tag = packed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const body = packed.subarray(IV_BYTES + TAG_BYTES);

  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
  } catch (cause) {
    throw new EncryptionFailure({
      kind: "authentication-failed",
      detail: `value failed to authenticate: wrong key, or the ciphertext was modified (${(cause as Error).message})`,
    });
  }
}

/**
 * Constant-time key comparison. Exposed because a caller checking "is this the same key" must not leak it through timing,
 * which a `===` on Buffers would.
 */
export function sameKey(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A short, non-reversible fingerprint so a user can tell two keys apart without seeing either. */
export function keyFingerprint(key: Buffer): string {
  // Not a security primitive: it is a label. A truncated hash is fine for "is this key A or B" and deliberately not reversible.
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}
