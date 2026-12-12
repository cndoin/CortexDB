import Database from "better-sqlite3";
import { createRequire } from "node:module";
import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { readBoundedFile } from "../ingest/bounded-file.js";

type CipherDatabase = Database.Database & { key(data: Buffer): number; rekey(data: Buffer): number };
type CipherConstructor = new (filename: string, options?: Database.Options) => CipherDatabase;
const require = createRequire(import.meta.url);
const SQLITE_HEADER = Buffer.from("SQLite format 3\0");

export function databaseFileKey(env: Record<string, string | undefined> = process.env): Buffer | null {
  const file = env.CORTEXDB_FILE_KEY_FILE;
  if (file === undefined) return null;
  if (!file.trim()) throw new Error("CORTEXDB_FILE_KEY_FILE must name a local key file.");
  const bytes = readBoundedFile(file, 32, "The database file key must contain 32 raw random bytes.");
  if (bytes.length !== 32) throw new Error("The database file key must contain 32 raw random bytes.");
  return bytes;
}

function cipherDriver(): CipherConstructor {
  try {
    return require("better-sqlite3-multiple-ciphers") as CipherConstructor;
  } catch {
    throw new Error("Whole-database encryption requires the optional SQLite3 Multiple Ciphers addon.");
  }
}

function validateKey(key: Buffer): void {
  if (key.length !== 32) throw new Error("A database file key must contain 32 raw random bytes.");
}

function configureCipher(db: CipherDatabase): void {
  db.pragma("cipher = 'chacha20'");
  db.pragma("legacy = 0");
  db.pragma("plaintext_header_size = 0");
}

export function isPlainDatabaseFile(path: string): boolean {
  if (!lstatSync(path).isFile()) throw new Error("Expected a regular database file.");
  const fd = openSync(path, "r");
  try {
    const header = Buffer.alloc(SQLITE_HEADER.length);
    if (readSync(fd, header, 0, header.length, 0) < header.length) throw new Error("Incomplete database file.");
    return header.equals(SQLITE_HEADER);
  } finally {
    closeSync(fd);
  }
}

export function requireEncryptedDatabase(path: string, allowEmpty = false): void {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (allowEmpty && (!entry || (entry.isFile() && entry.size === 0))) return;
  if (isPlainDatabaseFile(path)) {
    throw new Error("Expected an encrypted database file. Use db-file-encrypt to migrate plaintext databases.");
  }
}

export function openDatabase(
  path: string, options: Database.Options = {}, fileKey: Buffer | null = databaseFileKey(),
): Database.Database {
  if (!fileKey) return new Database(path, options);
  validateKey(fileKey);
  if (path === ":memory:") throw new Error("Whole-file encryption requires an on-disk database.");
  requireEncryptedDatabase(path, !options.readonly && !options.fileMustExist);
  const Cipher = cipherDriver();
  const db = new Cipher(path, options);
  const secret = Buffer.from(fileKey.toString("hex"), "ascii");
  try {
    configureCipher(db);
    const status = db.key(secret);
    if (status !== 0) throw new Error("SQLite rejected the file key.");
    db.prepare("SELECT count(*) FROM sqlite_schema").get();
    db.pragma("temp_store = MEMORY");
    return db;
  } catch {
    db.close();
    throw new Error("Could not open the encrypted database. Check the file key and database integrity.");
  } finally {
    secret.fill(0);
  }
}

/** Set a new page key on a private, disposable database copy. */
export function rekeyDatabaseCopy(path: string, oldKey: Buffer | null, fileKey: Buffer): void {
  validateKey(fileKey);
  const db = oldKey
    ? openDatabase(path, { fileMustExist: true }, oldKey) as CipherDatabase
    : new (cipherDriver())(path, { fileMustExist: true });
  const secret = Buffer.from(fileKey.toString("hex"), "ascii");
  try {
    db.pragma("journal_mode = DELETE");
    db.pragma("temp_store = MEMORY");
    if (!oldKey) configureCipher(db);
    const status = db.rekey(secret);
    if (status !== 0) throw new Error("SQLite rejected the new file key.");
  } catch {
    throw new Error("Could not encrypt the private database copy.");
  } finally {
    secret.fill(0);
    db.close();
  }
  requireEncryptedDatabase(path);
}
