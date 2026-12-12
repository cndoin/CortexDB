import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { embeddingModelFiles, MULTILINGUAL_EMBEDDING_MODEL, type EmbeddingDtype } from "../engine/embedder.js";

const revision = "2c4055b12046f11709e9df2c122e59ffbdc2f900";
const metadataSha256: Readonly<Record<string, string>> = {
  "config.json": "05b570bff786faa5c4604152aa16f19f77ed6dfc31e47dd0f3dd987078693ac7",
  "tokenizer.json": "b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441",
  "tokenizer_config.json": "3f5961b9ac86288cccdb97f32fb848d6187c78e1603958c53f3ea1f296b7d8a2",
};
const weightSha256: Record<EmbeddingDtype, string> = {
  q8: "66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc",
  q4: "65af77069823f5d9c2d9886b58bc6a9ee383943e879a97eeefa0330c52b7cfd5",
};

async function fileHash(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function download(file: string, target: string, expected: string, host: string) {
  const binary = file.endsWith(".onnx");
  const limit = binary ? 420 * 1024 * 1024 : 32 * 1024 * 1024;
  const response = await fetch(
    `https://${host}/${MULTILINGUAL_EMBEDDING_MODEL}/resolve/${revision}/${file}`,
    { signal: AbortSignal.timeout(15 * 60_000) },
  );
  if (!response.ok || !response.body) throw new Error(`Model download failed for ${file}: HTTP ${response.status}.`);
  const hash = createHash("sha256");
  let bytes = 0;
  const inspect = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > limit) return callback(new Error(`Model file exceeds its size limit: ${file}.`));
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body as ReadableStream<Uint8Array>), inspect, createWriteStream(target, { flags: "wx" }));
  if (hash.digest("hex") !== expected) throw new Error(`Model SHA-256 mismatch for ${file}.`);
}

export async function installModel(
  root: string,
  dtype: EmbeddingDtype,
  options: { mirror?: boolean; progress: (message: string) => void },
) {
  const host = options.mirror ? "hf-mirror.com" : "huggingface.co";
  const modelRoot = resolve(root);
  await mkdir(modelRoot, { recursive: true });
  const stage = await mkdtemp(join(modelRoot, ".cortexdb-model-"));
  const directory = join(modelRoot, MULTILINGUAL_EMBEDDING_MODEL);
  const hashes: Record<string, string> = {};
  const pending = new Set<string>();
  try {
    for (const file of embeddingModelFiles(dtype)) {
      const expected = file.endsWith(".onnx") ? weightSha256[dtype] : metadataSha256[file];
      const checksum = await fileHash(join(directory, file)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (checksum === undefined) pending.add(file);
      else if (checksum !== expected) throw new Error(`Existing model file differs: ${file}.`);
      hashes[file] = expected;
    }
    for (const file of pending) {
      const location = join(stage, file);
      await mkdir(dirname(location), { recursive: true });
      options.progress(`Downloading ${file}`);
      await download(file, location, hashes[file], host);
    }
    for (const file of pending) {
      const destination = join(directory, file);
      await mkdir(dirname(destination), { recursive: true });
      try {
        await link(join(stage, file), destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || await fileHash(destination) !== hashes[file]) throw error;
      }
    }
    return { model: MULTILINGUAL_EMBEDDING_MODEL, directory, revision, dtype, sha256: hashes };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
