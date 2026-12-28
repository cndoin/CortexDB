import { normalizeVector, packVector, unpackVector } from "../engine/embedder.js";

type Encoding = "float32" | "int8";

export function embeddingStorage(env: Record<string, string | undefined>): Encoding {
  const value = env.CORTEXDB_VECTOR_STORAGE;
  if (value === undefined || value === "float32") return "float32";
  if (value === "int8") return value;
  throw new Error("CORTEXDB_VECTOR_STORAGE must be float32 or int8");
}

const MAGIC = Buffer.from("CQ81");
const HEADER_BYTES = MAGIC.length + 8;
const MIN_DIMENSIONS = 16;

export function quantizeEmbedding(data: Buffer, dimensions: number): Buffer {
  if (dimensions < MIN_DIMENSIONS || data.length !== dimensions * Float32Array.BYTES_PER_ELEMENT) return data;
  const vector = unpackVector(data);
  let maximum = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) return data;
    maximum = Math.max(maximum, Math.abs(value));
  }
  const scale = maximum > 0 ? maximum / 127 : 1;
  const encoded = Buffer.alloc(dimensions + HEADER_BYTES);
  MAGIC.copy(encoded);
  encoded.writeDoubleLE(scale, MAGIC.length);
  for (let i = 0; i < dimensions; i++) {
    encoded.writeInt8(Math.round(vector[i] / scale), HEADER_BYTES + i);
  }
  return encoded;
}

function packedScale(data: Buffer, dimensions: number): number | undefined {
  if (dimensions < MIN_DIMENSIONS || data.length !== dimensions + HEADER_BYTES ||
      !data.subarray(0, MAGIC.length).equals(MAGIC)) return undefined;
  const scale = data.readDoubleLE(MAGIC.length);
  if (!Number.isFinite(scale) || scale <= 0 || scale > 3.403e38 / 127) {
    throw new Error("Invalid quantized embedding scale");
  }
  return scale;
}

export function validEmbedding(data: Buffer, dimensions: number) {
  if (data.length !== dimensions * 4) return packedScale(data, dimensions) !== undefined;
  // The tiered cache may hold legacy malformed Float32 bytes. Validate
  // without allocating vectors or marking a non-finite row as a cache hit.
  for (let offset = 0; offset < data.length; offset += 4) {
    if (!Number.isFinite(data.readFloatLE(offset))) return false;
  }
  return true;
}

export function decodeEmbedding(data: Buffer, dimensions: number): Buffer {
  const scale = packedScale(data, dimensions);
  if (scale === undefined) return data;
  const vector = new Float32Array(dimensions);
  for (let i = 0; i < dimensions; i++) vector[i] = scale * data.readInt8(HEADER_BYTES + i);
  return packVector(normalizeVector(vector));
}
