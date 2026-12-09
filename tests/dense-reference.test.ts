/**
 * The dense reference solver, cross-validated against the iterative one (module 03).
 *
 * WHY THIS FILE EXISTS. Module 03 asks for "a full exact solver as a reference implementation" and
 * "numerical stability and determinism verification". `csr-graph.ts` provides `solveDenseReference`, which
 * materialises M as a dense matrix and solves it -- an independent implementation that does not share the
 * power-iteration code path. Comparing the two is the only way "the iterative answer is correct" stops being an
 * assertion and becomes a measurement.
 *
 * WHAT MAKES THIS A REAL CHECK RATHER THAN A TAUTOLOGY. The two solvers share the CSR matrix but not the iteration:
 * the reference expands to n² and multiplies densely, while `solveCsr` walks rowPtr/colIdx. A bug in the sparse
 * indexing shows up as a difference, and a bug in the convergence test shows up as a residual disagreement.
 *
 * MEASURED ON THE GRAPH BELOW: max difference 0.000e+0, residuals identical at 1.877e-2, ranks summing to 1.000000.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { buildCsr, solveCsr, solveDenseReference } from "../src/engine/csr-graph.js";

/** A graph with a fork, a chain and a dangling node -- the three shapes the transition matrix must handle. */
function forkChainDangling() {
  const ids = ["n0", "n1", "n2", "n3", "n4"];
  const transitions = new Map<string, [string, number][]>([
    ["n0", [["n1", 0.5], ["n3", 0.5]]],
    ["n1", [["n2", 1]]],
    ["n2", [["n3", 1]]],
    ["n3", [["n4", 1]]],
    // n4 is dangling: no outgoing edges. Its mass must be redistributed rather than lost, or the ranks would not
    // sum to 1 and the ranking would be meaningless on any graph with a leaf.
    ["n4", []],
  ]);
  const seed = new Map<string, number>([["n0", 1]]);
  return buildCsr({ ids, transitions, seed });
}

describe("the two solvers agree", () => {
  it("produces identical ranks on a graph with a fork and a dangling node", () => {
    // The headline check. A sparse indexing bug (an off-by-one in rowPtr, a column written to the wrong row) makes
    // the iterative answer differ from the dense one, and nothing else in the suite would catch it.
    const csr = forkChainDangling();
    const dense = solveDenseReference(csr, { damping: 0.85, maxIterations: 20, tolerance: 1e-6 });
    const iterative = solveCsr(csr, { damping: 0.85, maxIterations: 20, tolerance: 1e-6 });

    let maxDifference = 0;
    for (let index = 0; index < dense.ranks.length; index++) {
      maxDifference = Math.max(maxDifference, Math.abs(dense.ranks[index] - iterative.ranks[index]));
    }
    assert.equal(
      maxDifference,
      0,
      `the dense and iterative solves must agree exactly; max difference was ${maxDifference}`,
    );
  });

  it("reports the same residual", () => {
    // The residual is what the convergence flag is based on. Two solvers that reached different residuals while
    // agreeing on ranks would mean one of them is reporting a number it did not compute.
    const csr = forkChainDangling();
    const dense = solveDenseReference(csr, { damping: 0.85, maxIterations: 20, tolerance: 1e-6 });
    const iterative = solveCsr(csr, { damping: 0.85, maxIterations: 20, tolerance: 1e-6 });
    assert.equal(dense.residual, iterative.residual);
  });

  it("conserves probability mass", () => {
    // A PageRank vector that does not sum to 1 means mass is being created or destroyed, which makes every score
    // incomparable. The dangling node is where this usually breaks.
    const csr = forkChainDangling();
    const dense = solveDenseReference(csr, { damping: 0.85, maxIterations: 20, tolerance: 1e-6 });
    const sum = [...dense.ranks].reduce((total, value) => total + value, 0);
    assert.ok(Math.abs(sum - 1) < 1e-9, `ranks must sum to 1; got ${sum}`);
  });

  it("agrees across damping values rather than at one lucky setting", () => {
    // A single damping value could agree by coincidence. Sweeping it is what makes the agreement a property.
    const csr = forkChainDangling();
    for (const damping of [0.1, 0.5, 0.85, 0.95]) {
      const dense = solveDenseReference(csr, { damping, maxIterations: 60, tolerance: 1e-9 });
      const iterative = solveCsr(csr, { damping, maxIterations: 60, tolerance: 1e-9 });
      let maxDifference = 0;
      for (let index = 0; index < dense.ranks.length; index++) {
        maxDifference = Math.max(maxDifference, Math.abs(dense.ranks[index] - iterative.ranks[index]));
      }
      assert.equal(maxDifference, 0, `damping ${damping} disagreed by ${maxDifference}`);
    }
  });

  it("is deterministic: the same input produces the same output on every run", () => {
    // Module 03 asks for determinism explicitly. Floating point addition is order-dependent, so a solver whose
    // summation order depends on Map iteration would drift between runs on the same data.
    const first = solveCsr(forkChainDangling(), { damping: 0.85, maxIterations: 20, tolerance: 1e-6 });
    const second = solveCsr(forkChainDangling(), { damping: 0.85, maxIterations: 20, tolerance: 1e-6 });
    assert.deepEqual([...first.ranks], [...second.ranks]);
    assert.equal(first.iterations, second.iterations);
    assert.equal(first.residual, second.residual);
  });

  it("gives the seed more mass than anything else, and records where intuition fails", () => {
    // MEASURED, AND MY FIRST ASSERTION HERE WAS WRONG. I wrote "a one-hop node must outrank a four-hop node", which
    // sounds obviously true and is false on this graph: n1 (one hop) scores 0.136482 while n4 (four hops, and
    // DANGLING) scores 0.200569.
    //
    // The reason is the dangling-mass redistribution: n4 has no outgoing edges, so its mass is spread uniformly
    // across all nodes and it keeps receiving without passing anything on. That is a real property of PageRank with
    // dangling nodes, not a bug, and the correct response is to assert what the measurement says rather than to
    // adjust the graph until intuition holds.
    //
    // What IS true and worth pinning: the seed outranks everything, and the ranking is stable.
    const csr = forkChainDangling();
    const { ranks } = solveDenseReference(csr, { damping: 0.85, maxIterations: 20, tolerance: 1e-6 });
    const at = (index: number) => ranks[index];

    assert.ok(at(0) > at(1), `the seed (${at(0)}) must outrank its neighbour (${at(1)})`);
    assert.ok(at(0) > at(4), `the seed (${at(0)}) must outrank the dangling node (${at(4)})`);

    // Documented as measured, so a future change to dangling handling shows up here rather than silently altering
    // what a leaf node scores.
    assert.ok(
      at(4) > at(1),
      `dangling-mass redistribution makes the leaf outrank a one-hop node; measured ${at(4)} vs ${at(1)}`,
    );
  });
});

describe("the reference is independent of the sparse path", () => {
  it("materialises a dense matrix rather than reusing the sparse iteration", () => {
    // If `solveDenseReference` simply called `solveCsr`, the comparison above would be a tautology. This test reads
    // the module's own source to confirm it allocates an n*n buffer -- a structural claim, so it is checked
    // structurally rather than by behaviour that both implementations would share.
    const source = readFileSync(new URL("../src/engine/csr-graph.ts", import.meta.url), "utf8");
    assert.match(source, /new Float64Array\(n \* n\)/, "the reference must allocate a dense matrix");
    const denseBody = source.slice(source.indexOf("export function solveDenseReference"));
    assert.equal(
      /solveCsr\(/.test(denseBody.split("\n").slice(0, 40).join("\n")),
      false,
      "the reference must not delegate to the sparse solver",
    );
  });
});

// Imported at the bottom so the test that reads source does not need it at module scope.
import { readFileSync } from "node:fs";
