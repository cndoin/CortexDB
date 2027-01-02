import { setTimeout as delay } from "node:timers/promises";
import type Database from "better-sqlite3";
import { WriteAdmissionTimeout } from "./operation-errors.js";

// Leave time for the transaction, reply and cleanup within the 30s HTTP budget.
export const writerWaitMs = 15_000;

/**
 * Wait for BEGIN IMMEDIATE without parking the HTTP event loop in SQLite's
 * synchronous busy handler. Only a failed BEGIN is safe to repeat. Never retry
 * the work, a failed COMMIT, or a transport error. No DB setting or lock
 * survives a yield. The inner service transaction uses a SQLite savepoint.
 */
export async function admitWrite<T>(
  db: Database.Database, signal: AbortSignal, work: () => T, budgetMs = writerWaitMs,
): Promise<T> {
  signal.throwIfAborted();
  if (db.memory || db.readonly || db.inTransaction) return work();
  const deadline = performance.now() + budgetMs;
  let entered = false;
  let pause = 4;
  const begin = db.transaction((restore: () => void) => {
    entered = true;
    restore();
    signal.throwIfAborted();
    return work();
  });
  for (;;) {
    signal.throwIfAborted();
    if (performance.now() >= deadline) throw new WriteAdmissionTimeout();
    if (db.inTransaction) throw new Error("Database connection already has a transaction");
    const previous = db.pragma("busy_timeout", { simple: true }) as number;
    const restore = () => { db.pragma("busy_timeout = " + previous); };
    db.pragma("busy_timeout = 0");
    try {
      return begin.immediate(restore);
    } catch (error) {
      if (entered || (error as {code?: string})?.code !== "SQLITE_BUSY") throw error;
    } finally {
      if (!entered) restore();
    }
    // Dephase writers in other services without multiplying the timeout
    // by the number of callers. The incoming request owns cancellation.
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new WriteAdmissionTimeout();
    await delay(Math.min(remaining, pause + Math.random() * pause), undefined, { signal });
    pause = Math.min(64, pause * 2);
  }
}
