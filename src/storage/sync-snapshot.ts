import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { link, lstat, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { Writable } from "node:stream";
import { listSnapshots } from "./backup-retention.js";
import { copyDatabase } from "./maintenance.js";
import { databaseFileKey, isPlainDatabaseFile, openDatabase } from "./database-connection.js";
import { ensureSyncIdentity } from "./sync-merge.js";

const MAGIC = Buffer.from("CDBSYNC1");
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + IV_BYTES;
const SNAPSHOT_NAME = /^cortexdb-[0-9TZ-]+-[\da-f-]{36}\.cdbsync$/;

export async function syncKey(file: string): Promise<Buffer> {
  if (!(await lstat(file)).isFile()) throw new Error("The snapshot key must be a regular file.");
  const fd = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await fd.stat();
    const bytes = Buffer.alloc(33);
    if (!info.isFile() || info.size !== 32 || (await fd.read(bytes)).bytesRead !== 32) {
      throw new Error("The snapshot key file must contain 32 raw random bytes.");
    }
    return bytes.subarray(0, 32);
  } finally {
    await fd.close();
  }
}

export async function initializeSyncKey(path: string): Promise<void> {
  const target = resolve(path);
  const stage = await mkdtemp(join(dirname(target), ".cortexdb-key-"));
  try {
    const temporary = join(stage, "key");
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(randomBytes(32));
      await file.sync();
    } finally {
      await file.close();
    }
    await link(temporary, target);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

function inDirectory(path: string, directory: string): boolean {
  const rest = relative(directory, path);
  return rest === "" || (rest !== ".." && !rest.startsWith(".." + sep) && !isAbsolute(rest));
}

function lstatIfExists(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

export async function requireOutsideSyncDir(path: string, directory: string): Promise<void> {
  const root = await realpath(directory);
  const parent = await realpath(dirname(resolve(path)));
  if (inDirectory(parent, root)) throw new Error("Keep the database and key outside the sync directory.");
  const entry = await lstatIfExists(path);
  if (entry && inDirectory(await realpath(path), root)) {
    throw new Error("Keep the database and key outside the sync directory.");
  }
}

export async function exportSyncSnapshot(
  database: string,
  directory: string,
  key: Buffer,
  historic?: { filename: string; verifySource: () => Promise<void> },
): Promise<string> {
  const root = await realpath(directory);
  if (historic && !SNAPSHOT_NAME.test(historic.filename)) throw new Error("Invalid historical snapshot filename.");
  await requireOutsideSyncDir(database, root);
  const localStage = await mkdtemp(join(dirname(resolve(database)), ".cortexdb-sync-"));
  try {
    const localCopy = join(localStage, "snapshot.db");
    const fileKey = isPlainDatabaseFile(database) ? null : databaseFileKey();
    if (!historic) {
      const source = openDatabase(database, { fileMustExist: true }, fileKey);
      try {
        if (!source.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'memory_nodes' AND type = 'table'").get()) {
          throw new Error("Expected a CortexDB database.");
        }
        ensureSyncIdentity(source);
      } finally {
        source.close();
      }
    }
    await copyDatabase(database, localCopy, { sourceFileKey: fileKey });
    await historic?.verifySource();

    const stage = await mkdtemp(join(root, ".cortexdb-encrypted-"));
    try {
      const encrypted = join(stage, "snapshot.part");
      const iv = randomBytes(IV_BYTES);
      const header = Buffer.concat([MAGIC, iv]);
      const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(header);
      const file = await open(encrypted, "wx", 0o600);
      try {
        await file.writeFile(header);
      } finally {
        await file.close();
      }
      await pipeline(createReadStream(localCopy), cipher, createWriteStream(encrypted, { flags: "a" }));
      const footer = await open(encrypted, "a");
      try {
        await footer.writeFile(cipher.getAuthTag());
        await footer.sync();
      } finally {
        await footer.close();
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const snapshot = join(root, historic?.filename ?? `cortexdb-${stamp}-${randomUUID()}.cdbsync`);
      await link(encrypted, snapshot);
      return snapshot;
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  } finally {
    await rm(localStage, { recursive: true, force: true });
  }
}

async function decryptSnapshot(sourcePath: string, key: Buffer, destination: () => Writable): Promise<void> {
  if (!(await lstat(sourcePath)).isFile()) throw new Error("The encrypted snapshot must be a regular file.");
  const source = await open(sourcePath, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await source.stat();
    if (!info.isFile() || info.size <= HEADER_BYTES + TAG_BYTES) throw new Error("Invalid CortexDB snapshot.");
    const tagAt = info.size - TAG_BYTES;
    const header = Buffer.alloc(HEADER_BYTES);
    const tag = Buffer.alloc(TAG_BYTES);
    if ((await source.read(header, 0, header.length, 0)).bytesRead !== header.length ||
        (await source.read(tag, 0, tag.length, tagAt)).bytesRead !== tag.length ||
        !header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("Invalid CortexDB snapshot header.");
    const decipher = createDecipheriv("aes-256-gcm", key, header.subarray(MAGIC.length))
      .setAAD(header).setAuthTag(tag);
    await pipeline(
      source.createReadStream({ start: HEADER_BYTES, end: tagAt - 1, autoClose: false }),
      decipher,
      destination(),
    );
  } finally {
    await source.close();
  }
}

export async function restoreSyncSnapshot(
  snapshot: string, directory: string, destination: string, key: Buffer,
): Promise<void> {
  if (!SNAPSHOT_NAME.test(snapshot)) throw new Error("Specify a CortexDB snapshot filename from the sync directory.");
  const root = await realpath(directory);
  await requireOutsideSyncDir(destination, root);
  const stage = await mkdtemp(join(dirname(resolve(destination)), ".cortexdb-sync-"));
  try {
    const plain = join(stage, "snapshot.db");
    await decryptSnapshot(join(root, snapshot), key, () => createWriteStream(plain, { flags: "wx", mode: 0o600 }));
    // Publish only after both authentication and SQLite integrity verification succeed.
    const destinationFileKey = databaseFileKey();
    const sourceFileKey = isPlainDatabaseFile(plain) ? null : destinationFileKey;
    await copyDatabase(plain, destination, { sourceFileKey, destinationFileKey });
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

function uuidFromHex(hex: string): string {
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
}

async function backupStamp(path: string): Promise<string> {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isFile()) throw new Error("Expected a regular backup file.");
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (await lstatIfExists(path + suffix)) throw new Error("Close all connections to the backup before migration.");
  }
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
}

type MigrationRecord = {
  source: string;
  snapshot?: string;
  action: "planned" | "created" | "present" | "failed";
  error?: string;
};

export async function migrateSyncBackups(
  database: string, directory: string, key: Buffer, preview: boolean, report: (event: MigrationRecord) => void,
) {
  const root = await realpath(directory);
  await requireOutsideSyncDir(database, root);
  const counts = { planned: 0, created: 0, present: 0, failed: 0 };
  for (const backup of listSnapshots(database)) {
    const source = backup.path;
    try {
      const stamp = await backupStamp(source);
      const verifySource = async () => {
        if (await backupStamp(source) !== stamp) throw new Error("The backup changed during migration.");
      };
      const digest = createHmac("sha256", key).update("CortexDB historical backup v1\0");
      const handle = await open(source, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
      try {
        for await (const bytes of handle.createReadStream({ autoClose: false })) digest.update(bytes);
      } finally {
        await handle.close();
      }
      await verifySource();
      const at = new Date(backup.takenAt).toISOString().replace(/[:.]/g, "-");
      const filename = `cortexdb-${at}-${uuidFromHex(digest.digest("hex"))}.cdbsync`;
      const snapshot = join(root, filename);
      let action: "planned" | "created" | "present" = "planned";
      if (!preview) {
        if (!(await lstatIfExists(snapshot))) {
          try {
            await exportSyncSnapshot(source, root, key, { filename, verifySource });
            action = "created";
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          }
        }
        if (action !== "created") {
          await decryptSnapshot(snapshot, key, () => new Writable({ write: (_chunk, _encoding, next) => next() }));
          action = "present";
        }
      }
      counts[action]++;
      report({ source, snapshot, action });
    } catch (error) {
      counts.failed++;
      report({ source, action: "failed", error: error instanceof Error ? error.message : "Backup migration failed." });
    }
  }
  return counts;
}
