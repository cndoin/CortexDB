import { unpackVector } from "../engine/embedder.js";
import { decodeEmbedding, validEmbedding } from "./embedding-codec.js";

export function hotVectorLimit(input?: number | string) {
  if (input === undefined) return undefined;
  if (!/^(0|[1-9][0-9]*)$/.test(String(input)) || !Number.isSafeInteger(Number(input))) {
    throw new Error("CORTEXDB_HOT_VECTORS must be a nonnegative safe integer");
  }
  return Number(input);
}

// Cold bytes belong to this snapshot. Reading from the live DB on a miss would
// mix revisions after concurrent deletion, rekeying or replacement.
export class TieredVectors implements ReadonlyMap<string, Float32Array> {
  static readonly valid = validEmbedding;
  private readonly hot = new Map<string, Float32Array>();

  constructor(
    private readonly ids: ReadonlyMap<string, string>,
    private readonly cold: ReadonlyMap<string, Buffer>,
    private readonly dimensions: number,
    private readonly limit: number,
  ) {}

  get size() { return this.ids.size; }
  has(id: string) { return this.ids.has(id); }
  keys() { return this.ids.keys(); }

  get(id: string) {
    const hash = this.ids.get(id);
    if (hash === undefined) return undefined;
    let vector = this.hot.get(hash);
    if (vector) {
      this.hot.delete(hash);
    } else {
      const bytes = this.cold.get(hash);
      if (!bytes) throw new Error("Incomplete embedding snapshot");
      vector = unpackVector(decodeEmbedding(bytes, this.dimensions));
      if (!this.limit) return vector;
      if (this.hot.size >= this.limit) this.hot.delete(this.hot.keys().next().value!);
    }
    this.hot.set(hash, vector);
    return vector;
  }

  *entries(): MapIterator<[string, Float32Array]> {
    for (const id of this.keys()) yield [id, this.get(id)!] as [string, Float32Array];
  }
  *values(): MapIterator<Float32Array> {
    for (const id of this.keys()) yield this.get(id)!;
  }
  [Symbol.iterator]() { return this.entries(); }
  forEach(fn: (v: Float32Array, id: string, map: ReadonlyMap<string, Float32Array>) => void, receiver?: unknown) {
    for (const [id, vector] of this) fn.call(receiver, vector, id, this);
  }
}
