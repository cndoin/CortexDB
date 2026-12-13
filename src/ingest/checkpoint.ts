import Database from "better-sqlite3";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";

const applicationId = 0x43445731;

interface CheckpointRow { roots: string; files: string; revision: number }

/** Store file fingerprints separately from the memory database and the emitted candidate text. */
export function openCaptureCheckpoint(filename: string, paths: string[], destination?: string) {
  const path = resolve(filename);
  const excludedPaths = [path, path + "-journal", path + "-wal", path + "-shm"];
  if (paths.some((root) => excludedPaths.includes(root))) {
    throw new Error("The capture checkpoint cannot also be an input file.");
  }
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) throw new Error("The capture checkpoint must be a regular file.");
  const db = new Database(path, { timeout: 5000 });
  const inputs = [...new Set(paths)].sort();
  const roots = JSON.stringify(destination ? { inputs, destination } : inputs);

  try {
    const row = db.transaction(() => {
      const id = db.pragma("application_id", { simple: true });
      if (id === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
        db.pragma(`application_id = ${applicationId}`);
        db.exec(`CREATE TABLE capture_checkpoint (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          roots TEXT NOT NULL,
          files TEXT NOT NULL,
          revision INTEGER NOT NULL
        )`);
        db.prepare("INSERT INTO capture_checkpoint VALUES (1, ?, '[]', 0)").run(roots);
      } else if (id !== applicationId) {
        throw new Error("The selected file is not a CortexDB capture checkpoint.");
      }
      const saved = db.prepare("SELECT roots, files, revision FROM capture_checkpoint WHERE id = 1").get() as CheckpointRow;
      if (saved.roots !== roots) throw new Error("The capture checkpoint belongs to different input paths or a different review destination. Choose a separate --state file.");
      return saved;
    }).immediate();

    const entries: unknown = JSON.parse(row.files);
    if (!Array.isArray(entries) || !entries.every((entry) => Array.isArray(entry) && entry.length === 2 &&
        typeof entry[0] === "string" && typeof entry[1] === "string")) {
      throw new Error("The capture checkpoint contains invalid file fingerprints.");
    }
    const files = new Map<string, string>(entries);
    const update = db.prepare("UPDATE capture_checkpoint SET files = ?, revision = revision + 1 WHERE id = 1 AND revision = ?");
    return {
      excludedPaths,
      files,
      save(current: ReadonlyMap<string, string>): void {
        const serialized = JSON.stringify([...current]);
        if (serialized === row.files) return;
        if (update.run(serialized, row.revision).changes !== 1) {
          throw new Error("Another watcher updated the capture checkpoint. Restart with the current state or use a separate --state file.");
        }
        row.files = serialized;
        row.revision++;
      },
      close(): void { db.close(); },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
