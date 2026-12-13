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
type Slot = { worker: Worker; busy: boolean; detach?: () => void };
const workerPath = join(dirname(fileURLToPath(import.meta.url)), "search-worker.js");

export class SearchPool {
  private readonly queue: WorkQueue;
  private readonly slots = new Set<Slot>();

  constructor(concurrent: number, private readonly create = () => new Worker(workerPath)) {
    this.queue = new WorkQueue({ concurrent, pending: 32 });
  }

  run(job: SearchJob, request: AbortSignal, lifetime?: AbortSignal): Promise<SearchPayload> {
    const signal = lifetime ? AbortSignal.any([request, lifetime]) : request;
    return this.queue.run(signal, () => {
      let selected = [...this.slots].find(({ busy }) => !busy);
      if (!selected) {
        const worker = this.create();
        const slot: Slot = { worker, busy: false };
        worker.on("error", () => this.slots.delete(slot));
        worker.once("exit", () => {
          slot.detach?.();
          this.slots.delete(slot);
        });
        this.slots.add(slot);
        selected = slot;
      }
      const slot = selected;
      slot.detach?.();
      slot.detach = undefined;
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
          // Idle workers retain the last read-only connection. Retire them
          // with that service, unless another request has already taken over.
          if (lifetime) {
            const retire = () => {
              this.slots.delete(slot);
              void worker.terminate();
            };
            lifetime.addEventListener("abort", retire, { once: true });
            slot.detach = () => lifetime.removeEventListener("abort", retire);
          }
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
export function workerSearch(job: SearchJob, signal?: AbortSignal, lifetime?: AbortSignal): Promise<SearchPayload> | undefined {
  const value = process.env.CORTEXDB_SEARCH_WORKERS;
  if (!isMainThread || value === undefined || value === "0") return;
  if (!/^[1-8]$/.test(value)) throw new Error("CORTEXDB_SEARCH_WORKERS must be between 0 and 8");
  if (!existsSync(workerPath)) throw new Error("Search workers require the compiled CLI. Run npm run build:cli.");
  pool ??= new SearchPool(Number(value));
  return pool.run(job, signal ?? AbortSignal.timeout(30_000), lifetime);
}
