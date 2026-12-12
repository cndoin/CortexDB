export interface WorkQueueOptions {
  concurrent?: number;
  pending?: number;
}

export class WorkQueueFull extends Error {
  readonly statusCode = 503;
  constructor() {
    super("CortexDB request queue is full");
  }
}

export class WorkQueue {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly concurrent: number;
  private readonly pending: number;

  constructor(options: WorkQueueOptions = {}) {
    this.concurrent = options.concurrent ?? 8;
    this.pending = options.pending ?? 32;
    if (!Number.isSafeInteger(this.concurrent) || this.concurrent < 1 || this.concurrent > 1024 ||
        !Number.isSafeInteger(this.pending) || this.pending < 0 || this.pending > 16384) {
      throw new Error("Work queue limits must be 1–1024 concurrent and 0–16384 pending requests.");
    }
  }

  async run<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.active >= this.concurrent && this.waiting.length >= this.pending) throw new WorkQueueFull();

    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const index = this.waiting.indexOf(start);
        if (index >= 0) this.waiting.splice(index, 1);
        reject(signal.reason);
      };
      const finish = () => {
        signal.removeEventListener("abort", onAbort);
        this.active--;
        this.waiting.shift()?.();
      };
      const start = () => {
        this.active++;
        void Promise.resolve().then(() => {
          signal.throwIfAborted();
          return work();
        }).then((value) => {
          resolve(value);
          finish();
        }, (error: unknown) => {
          reject(error);
          finish();
        });
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (this.active < this.concurrent) start();
      else this.waiting.push(start);
    });
  }
}

export function workQueueFromEnv(env: Record<string, string | undefined> = process.env): WorkQueueOptions {
  const read = (name: string) => {
    const value = env[name];
    if (value === undefined) return undefined;
    if (!/^\d+$/.test(value)) throw new Error(`${name} must be an integer.`);
    return Number(value);
  };
  return { concurrent: read("CORTEXDB_MAX_INFLIGHT"), pending: read("CORTEXDB_MAX_QUEUED") };
}
