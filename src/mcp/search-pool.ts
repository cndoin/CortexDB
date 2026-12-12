import { existsSync } from "node:fs";
import { isMainThread, Worker } from "node:worker_threads";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SearchPayload } from "./handlers.js";
import type { SynPPRConfig } from "../engine/types.js";
import { WorkQueue } from "./work-queue.js";

export interface SearchProfile {
  id: string;
  path: string;
  config: SynPPRConfig;
  fieldKey?: Uint8Array;
  fileKey: Uint8Array | null;
  persistGraph: boolean;
  lowMemory: boolean;
}
export interface SearchJob {
  profile: SearchProfile;
  input: Record<string, unknown>;
  now: number;
}
type SearchReply = { result: SearchPayload } | { error: string };
type Slot = { worker: Worker; busy: boolean };
const workerPath = join(dirname(fileURLToPath(import.meta.url)), "search-worker.js");

class SearchPool {
  private readonly queue: WorkQueue;
  private readonly slots = new Set<Slot>();

  constructor(concurrent: number) {
    this.queue = new WorkQueue({ concurrent, pending: 32 });
  }

  run(job: SearchJob, signal: AbortSignal): Promise<SearchPayload> {
    return this.queue.run(signal, () => {
      let selected = [...this.slots].find(({ busy }) => !busy);
      if (!selected) {
        const worker = new Worker(workerPath);
        const slot = { worker, busy: false };
        worker.on("error", () => this.slots.delete(slot));
        worker.once("exit", () => this.slots.delete(slot));
        this.slots.add(slot);
        selected = slot;
      }
      const slot = selected;
      const worker = slot.worker;
      slot.busy = true;
      worker.ref();
      return new Promise<SearchPayload>((resolve, reject) => {
        const cleanup = () => {
          signal.removeEventListener("abort", abort);
          worker.removeListener("error", onError);
          worker.removeListener("exit", onExit);
          worker.removeListener("message", onResult);
        };
        const abort = () => {
          cleanup();
          this.slots.delete(slot);
          void worker.terminate().then(
            () => reject(signal.reason),
            () => reject(signal.reason),
          );
        };
        const onError = (error: Error) => {
          cleanup();
          this.slots.delete(slot);
          reject(error);
        };
        const onExit = () => onError(new Error("Search worker stopped"));
        const onResult = (message: SearchReply) => {
          cleanup();
          slot.busy = false;
          worker.unref();
          if ("error" in message) reject(new Error(message.error));
          else resolve(message.result);
        };
        worker.once("message", onResult);
        worker.once("error", onError);
        worker.once("exit", onExit);
        signal.addEventListener("abort", abort, { once: true });
        try {
          worker.postMessage(job);
        } catch (error) {
          cleanup();
          this.slots.delete(slot);
          void worker.terminate().then(() => reject(error), () => reject(error));
        }
      });
    });
  }
}

let pool: SearchPool | undefined;
export function workerSearch(job: SearchJob, signal?: AbortSignal): Promise<SearchPayload> | undefined {
  const value = process.env.CORTEXDB_SEARCH_WORKERS;
  if (!isMainThread || value === undefined || value === "0") return;
  if (!/^[1-8]$/.test(value)) throw new Error("CORTEXDB_SEARCH_WORKERS must be between 0 and 8");
  if (!existsSync(workerPath)) throw new Error("Search workers require the compiled CLI. Run npm run build:cli.");
  pool ??= new SearchPool(Number(value));
  return pool.run(job, signal ?? AbortSignal.timeout(30_000));
}
