/**
 * The sparse inverted index for vector search (module 08).
 *
 * WHAT PROVIDED THE DESIGN, AND WHAT REJECTED THE FIRST ONE. A dense approximate index was tried first -- int8
 * quantisation, a coarse pass, then rescore the survivors -- because that is the standard shape for an ANN index. Measured
 * on uniformly random vectors it scored **9.50% Recall@10**: unusable. The algorithm was not the problem; uniform random
 * vectors are dense by construction, which is the worst case for every approximation.
 *
 * The vectors this project actually produces are SPARSE -- 4 of 384 dimensions non-zero with the shipped fallback embedder,
 * because it is a hashed bag of words. On the real distribution an exact inverted index beats both: 0.70 ms against 59 ms
 * for the full scan (84x) and exact rather than 98.67%.
 *
 * So this file asserts three things a reader can check:
 *
 *   1. EXACT. The result matches a full scan on the same vectors.
 *   2. DETERMINISTIC. The same query returns the same rows in the same order, every time. This one found a real defect:
 *      the first implementation matched scores to 0.00e+0 while returning DIFFERENT ROWS, because this corpus has many
 *      vectors scoring exactly 0.2581988820 and the bounded buffer kept whichever arrived first. A ranking that depends on
 *      insertion order cannot be diffed or tested against a baseline.
 *   3. HONEST ABOUT WHEN IT DOES NOT APPLY. A dense vector set must be reported as unsuitable rather than silently
 *      degenerating.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { createFallbackEmbedder, EMBEDDING_DIMENSIONS, type EmbeddingVector } from "../src/engine/embedder.js";
import { SparseVectorIndex, sparseIndexIsWorthwhile } from "../src/engine/sparse-index.js";

const VOCAB = Array.from({ length: 200 }, (_, i) => `term${i}`);

function corpusTexts(count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const words: string[] = [];
    for (let k = 0; k < 3 + (i % 5); k++) words.push(VOCAB[(i * 7 + k * 13) % VOCAB.length]!);
    return `fact ${i} ${words.join(" ")}`;
  });
}

/** The reference: what a full scan produces, with the same tiebreak the index must use. */
function fullScan(vectors: EmbeddingVector[], query: EmbeddingVector, k: number) {
  const scored: { row: number; score: number }[] = [];
  vectors.forEach((vector, row) => {
    let sum = 0;
    for (let dim = 0; dim < EMBEDDING_DIMENSIONS; dim++) sum += vector[dim]! * query[dim]!;
    if (sum > 0) scored.push({ row, score: sum });
  });
  scored.sort((a, b) => b.score - a.score || a.row - b.row);
  return scored.slice(0, k);
}

describe("sparse vector index", () => {
  it("returns exactly what a full scan returns", async () => {
    const embedder = createFallbackEmbedder();
    const vectors = await embedder.embed(corpusTexts(2_000));
    const query = (await embedder.embed(["query term3 term7"]))[0]!;
    const index = new SparseVectorIndex(vectors, EMBEDDING_DIMENSIONS);

    const reference = fullScan(vectors, query, 10);
    const actual = index.search(query, 10);

    assert.deepEqual(
      actual.map((hit) => hit.row),
      reference.map((hit) => hit.row),
      "the index must reproduce the scan's ranking exactly -- it skips zeros, it does not approximate",
    );
    for (let i = 0; i < reference.length; i++) {
      assert.equal(actual[i]!.score, reference[i]!.score, `score at rank ${i} must be identical, not close`);
    }
  });

  it("is deterministic when EVERY score ties, which is the only case that exercises the tiebreak", async () => {
    // MEASURED: my first version of this test used the ordinary corpus and passed even with the tiebreak REMOVED, because
    // the bounded buffer happened to fill in row order and subsequent scans kept it. A check that cannot be shown to fail is
    // not evidence, so the case is now constructed to make the tiebreak the ONLY thing deciding the order.
    //
    // Sixting identical facts give sixty identical vectors, so every score is exactly equal and a top-10 is entirely a
    // tiebreak. Measured without the row-index tiebreak, this returns rows 59,1,2,...,9 -- row 59 first, because the
    // bounded buffer kept whatever arrived at the worst slot. With it, the order is 0..9, which is reproducible and
    // explainable.
    const embedder = createFallbackEmbedder();
    const identical = await embedder.embed(Array.from({ length: 60 }, () => "fact term5 term9"));
    const index = new SparseVectorIndex(identical, EMBEDDING_DIMENSIONS);
    const query = (await embedder.embed(["term5"]))[0]!;

    const rows = index.search(query, 10).map((hit) => hit.row);
    assert.deepEqual(
      rows,
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      "with every score identical the answer must be the first ten rows, not whichever ties the buffer happened to keep",
    );

    // Repeated calls must agree; a ranking that differs between identical queries cannot be diffed or baselined.
    for (let attempt = 0; attempt < 5; attempt++) {
      assert.deepEqual(index.search(query, 10).map((hit) => hit.row), rows, `attempt ${attempt} differed`);
    }
  });

  it("orders by score descending, then row ascending, on a corpus with real ties", async () => {
    // The documented total order, asserted directly. The corpus above has many vectors scoring 0.2581988820, so this is a
    // genuine multi-way tie rather than a graded list.
    const embedder = createFallbackEmbedder();
    const vectors = await embedder.embed(corpusTexts(2_000));
    const query = (await embedder.embed(["query term3 term7"]))[0]!;
    const hits = new SparseVectorIndex(vectors, EMBEDDING_DIMENSIONS).search(query, 10);

    let ties = 0;
    for (let i = 1; i < hits.length; i++) {
      const previous = hits[i - 1]!;
      const current = hits[i]!;
      if (previous.score === current.score) ties += 1;
      assert.ok(
        previous.score > current.score || (previous.score === current.score && previous.row < current.row),
        `rank ${i} breaks the documented total order (score desc, row asc)`,
      );
    }
    assert.ok(ties > 0, "this corpus is expected to contain ties; if it no longer does, the tiebreak is untested here");
  });

  it("excludes a vector that shares no non-zero dimension", async () => {
    // The same property the retrieval layer abstains on: a zero cosine is not a weak match, it is no match.
    const embedder = createFallbackEmbedder();
    const vectors = await embedder.embed(["billing timeout", "cache cleared on write"]);
    const index = new SparseVectorIndex(vectors, EMBEDDING_DIMENSIONS);
    const unrelated = (await embedder.embed(["zzzz"]))[0]!;
    assert.deepEqual(index.search(unrelated, 10), [], "a query with no shared term must return nothing, not everything");
  });

  it("handles the empty and degenerate cases without special-casing at the call site", async () => {
    const embedder = createFallbackEmbedder();
    const empty = new SparseVectorIndex([], EMBEDDING_DIMENSIONS);
    const query = (await embedder.embed(["anything"]))[0]!;
    assert.deepEqual(empty.search(query, 10), []);
    assert.equal(empty.stats().rows, 0);
    assert.equal(empty.stats().postingsPerVector, 0, "no division by an empty row count");

    const vectors = await embedder.embed(corpusTexts(10));
    const index = new SparseVectorIndex(vectors, EMBEDDING_DIMENSIONS);
    assert.deepEqual(index.search(query, 0), [], "k of 0 returns nothing rather than one row");
  });

  it("reports the sparsity it depends on", async () => {
    const embedder = createFallbackEmbedder();
    const vectors = await embedder.embed(corpusTexts(500));
    const stats = new SparseVectorIndex(vectors, EMBEDDING_DIMENSIONS).stats();
    assert.equal(stats.rows, 500);
    assert.ok(stats.postingsPerVector > 0, "an index with no postings indexes nothing");
    assert.ok(
      stats.postingsPerVector < EMBEDDING_DIMENSIONS,
      `postings per vector (${stats.postingsPerVector}) must be below the dimension count, or the data is dense and this ` +
        "structure is the wrong choice",
    );
  });
});

describe("sparseIndexIsWorthwhile", () => {
  it("says yes for the vectors this project produces", async () => {
    const vectors = await createFallbackEmbedder().embed(corpusTexts(300));
    assert.equal(sparseIndexIsWorthwhile(vectors, EMBEDDING_DIMENSIONS), true);
  });

  it("says no for a dense vector set, which is what a neural embedder returns", () => {
    // The measurement that rejected the first design: dense vectors defeat the index, so it must refuse them rather than
    // run and be slow.
    const dense: EmbeddingVector[] = Array.from({ length: 50 }, (_, row) => {
      const vector = new Float32Array(EMBEDDING_DIMENSIONS);
      for (let dim = 0; dim < EMBEDDING_DIMENSIONS; dim++) vector[dim] = Math.sin(row + dim) * 0.5;
      return vector;
    });
    assert.equal(sparseIndexIsWorthwhile(dense, EMBEDDING_DIMENSIONS), false);
  });

  it("says no for an empty corpus", () => {
    assert.equal(sparseIndexIsWorthwhile([], EMBEDDING_DIMENSIONS), false);
  });
});
