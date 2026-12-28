/**
 * Embedding-backend lifecycle (module 07's plugin interface, module 20's coverage gate).
 *
 * WHY THE ERROR PATHS MATTER HERE MORE THAN THE HAPPY PATH. A pluggable embedder is third-party code: it can return
 * the wrong number of vectors, or vectors of the wrong width. Accepting either would write a malformed vector into the
 * cache, and the failure would surface much later as a similarity score that is simply wrong -- with nothing to point
 * at. So the two validation branches are the ones worth testing:
 *
 *     vectors.length !== texts.length              -> refuse
 *     vector.length !== embedder.dimensions        -> refuse
 *
 * THE RESTORE BRANCH IS THE OTHER ONE. `useEmbedder` swaps the backend and restores the previous one if the swap
 * throws. Without that, a failed model load would leave the service holding a half-initialised embedder: queries would
 * keep trying to use it and every one of them would fail.
 *
 * MEASURED: these branches had no test, so removing either validation would have passed the suite.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import type { Embedder } from "../src/engine/embedder.js";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");

let dir: string;
let service: MemoryService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-embed-lifecycle-"));
  service = new MemoryService({ dbPath: join(dir, "e.db") });
  service.refresh(NOW);
});

afterEach(() => {
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A well-behaved embedder: deterministic, correct width, one vector per input. */
function goodEmbedder(dimensions = 4): Embedder {
  return {
    model: "test-good",
    isNeural: true,
    dimensions,
    embed: async (texts: string[]) =>
      texts.map((text) => {
        // MEASURED: `EmbeddingVector` is a Float32Array, not number[]. A plain array typechecks as `number[][]` and
        // fails at runtime inside `packVector`, which does `Buffer.from(vector)` on undefined.
        const vector = new Float32Array(dimensions);
        // A stable, content-dependent value, so a similarity calculation has something to work with.
        for (let index = 0; index < text.length; index++) {
          vector[index % dimensions] += (text.charCodeAt(index) % 17) / 17;
        }
        return vector;
      }),
  };
}

describe("the service reports whether a backend is installed", () => {
  it("says no before one is attached", () => {
    // `usesNeuralSeeds` gates the dense path. Reporting yes when nothing is installed would make every query try to
    // embed with an absent backend.
    assert.equal(service.usesNeuralSeeds, false);
  });

  it("says yes after one is attached", () => {
    return service.useEmbedder(goodEmbedder()).then(() => {
      assert.equal(service.usesNeuralSeeds, true);
    });
  });

  it("says no again after the backend is disabled", () => {
    // `disableEmbedder` is the branch that lets a host drop back to lexical retrieval without restarting, which is what
    // a memory-constrained machine wants.
    return service.useEmbedder(goodEmbedder()).then(() => {
      assert.equal(service.usesNeuralSeeds, true);
      service.disableEmbedder();
      assert.equal(service.usesNeuralSeeds, false, "disabling must actually clear the backend");
    });
  });
});

describe("a malformed embedder is refused, not stored", () => {
  it("refuses a backend that returns the wrong NUMBER of vectors", async () => {
    // One vector for two inputs would silently misalign every embedding with its text, and the resulting similarity
    // scores would be wrong with nothing to point at.
    const short = {
      model: "test-short",
      isNeural: true,
      dimensions: 4,
      // Two inputs, one vector.
      embed: async () => [new Float32Array([1, 0, 0, 0])],
    } satisfies Embedder;

    service.upsert({ content: "the first fact", topic: "a" });
    service.upsert({ content: "the second fact", topic: "b" });

    await assert.rejects(() => service.useEmbedder(short), /dimensions|Invalid/i);
  });

  it("refuses a backend that returns the wrong WIDTH", async () => {
    // A vector of the wrong length cannot be compared with the ones already in the cache, and a partial write would
    // leave the cache inconsistent with itself.
    const narrow = {
      model: "test-narrow",
      isNeural: true,
      dimensions: 4,
      // Claims 4 dimensions, returns 2.
      embed: async (texts: string[]) => texts.map(() => new Float32Array([1, 0])),
    } satisfies Embedder;

    service.upsert({ content: "a fact to embed", topic: "a" });

    await assert.rejects(() => service.useEmbedder(narrow), /dimensions|Invalid/i);
  });

  it("accepts a well-formed backend", async () => {
    // The control: a service that refused every backend would pass both tests above and be useless.
    service.upsert({ content: "a fact to embed", topic: "a" });
    const result = await service.useEmbedder(goodEmbedder());
    assert.ok(typeof result.computed === "number");
    assert.equal(service.usesNeuralSeeds, true);
  });
});

describe("a failed swap restores the previous backend", () => {
  it("keeps the working backend when the new one throws", async () => {
    // MEASURED branch: `if (this.neural === neural) this.neural = previous`. Without it a failed load leaves the
    // service pointing at a half-initialised embedder, and every subsequent query fails for a reason unrelated to the
    // model that failed.
    await service.useEmbedder(goodEmbedder());
    assert.equal(service.usesNeuralSeeds, true);

    // A backend that throws on the first embed. `useEmbedder` embeds the corpus, so this fails during the swap.
    const broken = {
      model: "test-broken",
      isNeural: true,
      dimensions: 4,
      embed: async () => {
        throw new Error("model load failed");
      },
    } satisfies Embedder;

    service.upsert({ content: "a fact that must still be embeddable", topic: "a" });
    await assert.rejects(() => service.useEmbedder(broken));

    // The previous backend must be back in place: the service must still answer a neural query.
    assert.equal(service.usesNeuralSeeds, true, "a failed swap must not leave the service without a backend");
    const trace = service.query("a fact that must still be embeddable", { topK: 3, now: NOW });
    assert.ok(trace.ranked.length > 0, "and queries must still work through it");
  });
});

it("reopens encrypted mixed-precision snapshots with identical neural rankings after eviction", async () => {
  const dbPath = join(dir, "tiered.db");
  const encryptionKey = Buffer.alloc(32, 9);
  const run = async (hotVectors?: number, initial = false) => {
    const db = new MemoryService({ dbPath, encryptionKey, hotVectors,
      embeddingStorage: initial ? "float32" : "int8", config: { now: NOW } });
    const times = { valid_from: new Date(NOW).toISOString(), recorded_at: new Date(NOW).toISOString() };
    try {
      if (initial) db.bulkLoad([{ id: "a", content: "alpha", ...times }]);
      else if (hotVectors === 1) db.bulkLoad([{ id: "b", content: "beta", ...times }, { id: "c", content: "gamma", ...times }]);
      const stats = await db.useEmbedder(goodEmbedder(64));
      assert.equal(stats.computed, initial ? 1 : hotVectors === 1 ? 2 : 0);
      const trace = await db.queryAsync(initial ? "alpha" : "beta", { now: NOW, seedMode: "hybrid" });
      assert.equal(trace.embeddingModel, "test-good");
      assert.ok(trace.ranked.length);
      return trace.ranked;
    } finally {
      db.close();
    }
  };
  await run(undefined, true);
  const tiered = await run(1);
  assert.deepEqual(await run(0), tiered);
  assert.deepEqual(await run(), tiered);
});


it("rejects non-finite backends before model activation or any cache write", async () => {
  const old = goodEmbedder(2);
  await service.useEmbedder(old);
  const bad = {model:"bad-nan",dimensions:2,isNeural:true,
    embed:async (texts:string[]) => texts.map(() => Float32Array.of(NaN,1))} satisfies Embedder;
  // The empty-corpus warmup must not falsely report success.
  await assert.rejects(() => service.useEmbedder(bad), /warmup/);
  assert.equal(service.activeEmbeddingModel, old.model);
  service.upsert({ content:"synthetic alpha" });
  service.upsert({ content:"synthetic beta" });
  await assert.rejects(() => service.useEmbedder(bad), /non-finite/);
  assert.equal(service.store.embeddingStats().by_model[bad.model], undefined);
  assert.equal(service.activeEmbeddingModel, old.model);
});

it("rejects extra or non-finite query vectors instead of reporting a successful semantic path", async () => {
  service.upsert({content:"synthetic alpha"});
  let bad = false;
  let extra = false;
  await service.useEmbedder({
    model:"query-probe", dimensions:2,isNeural:true,
    embed:async (texts:string[]) => bad ? [Float32Array.of(Infinity,0)] :
      extra ? [Float32Array.of(1,0),Float32Array.of(0,1)] : texts.map(() => Float32Array.of(1,0))
  });
  for (const mode of ["bad", "extra"]) {
    bad = mode === "bad"; extra = mode === "extra";
    await assert.rejects(() => service.queryAsync("synthetic alpha"), /Invalid query embedding/);
    const routed = await service.executeRoute("synthetic alpha", {router:{force:"semantic"}});
    assert.equal(routed.execution.find(x => x.path === "vector")?.status, "failed");
    assert.deepEqual(routed.ranked, []);
  }
  bad = false; extra = false;
  assert.ok((await service.queryAsync("synthetic alpha")).ranked.length);
});

it("regenerates malformed legacy cached vectors in normal and tiered modes", async () => {
  for (const hotVectors of [undefined, 0, 1]) {
    const db = new MemoryService({dbPath:":memory:", hotVectors});
    try {
      db.upsert({content:"synthetic alpha"});
      const e = goodEmbedder(2);
      await db.useEmbedder(e);
      const corrupt = Buffer.alloc(8);
      corrupt.writeFloatLE(NaN, 0);
      db.store.db.prepare("UPDATE memory_embeddings SET vector=?").run(corrupt);
      assert.deepEqual(await db.useEmbedder(e), {computed:1, cached:0});
      const persisted = db.store.db.prepare("SELECT vector FROM memory_embeddings").pluck().get() as Buffer;
      assert.ok(Number.isFinite(persisted.readFloatLE(0)));
      assert.ok((await db.queryAsync("synthetic alpha")).ranked.length);
    } finally {db.close();}
  }
});
