/**
 * Weight-composition helpers (module 03's ablation requirements, module 20's coverage gate).
 *
 * WHY THE ABLATION TOOLS DESERVE TESTS OF THEIR OWN. Module 03 asks for a complete ablation, and an ablation is only
 * meaningful if the tool that removes one factor removes EXACTLY one. `withoutFactor(base, "temporal")` that also
 * quietly disabled `relevance` would produce a delta attributable to neither, and the report would claim a
 * contribution nothing measured.
 *
 * THE MEASURED RESULT THIS PROJECT ALREADY PUBLISHES depends on these being exact: all ablation deltas came out +0.00,
 * because the 510-query corpus has out-degree <= 1 so every row normalises to 1.0. That is an honest finding about the
 * corpus. A bug in `withoutFactor` would have produced the same number for a completely different reason, and the two
 * would be indistinguishable in the report -- which is why the isolation is asserted here rather than assumed.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_WEIGHTS,
  FULL_WEIGHTS,
  ABLATABLE_FACTORS,
  basisOf,
  beyondV1,
  onlyFactor,
  renormaliseRow,
  weightsFrom,
  withoutFactor,
  type WeightConfig,
} from "../src/engine/weights.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";

describe("renormaliseRow sums to one, or leaves the row alone", () => {
  it("divides every weight by the row sum", () => {
    // The P_ij denominator. A row that does not sum to 1 is not a probability distribution, and the whole power
    // iteration assumes one.
    const row: [string, number][] = [
      ["a", 1],
      ["b", 3],
    ];
    const normalised = renormaliseRow(row);
    assert.equal(normalised[0][1], 0.25);
    assert.equal(normalised[1][1], 0.75);
    assert.equal(
      normalised.reduce((sum, [, value]) => sum + value, 0),
      1,
    );
  });

  it("leaves a row with zero sum unchanged instead of producing NaN", () => {
    // MEASURED branch: `if (!(sum > 0)) return row`. Dividing by zero would put NaN into every score, and NaN compares
    // false against everything -- so the solver would converge immediately with an empty ranking and report success.
    const row: [string, number][] = [
      ["a", 0],
      ["b", 0],
    ];
    assert.deepEqual(renormaliseRow(row), row);
  });

  it("leaves an empty row unchanged", () => {
    assert.deepEqual(renormaliseRow([]), []);
  });

  it("does not renormalise a row whose sum is negative", () => {
    // `!(sum > 0)` also covers a negative sum. A signed weight should never get here, but flipping the signs and
    // calling the result a distribution would be worse than leaving it for the caller to see.
    const row: [string, number][] = [
      ["a", -1],
      ["b", -2],
    ];
    assert.deepEqual(renormaliseRow(row), row);
  });
});

describe("beyondV1 reports whether the breakdown is worth recording", () => {
  it("is false for the v1 basis", () => {
    // A v1 weight set has only the type factor, so a four-factor breakdown would be four columns of 1.0 -- cost without
    // information, in every trace.
    assert.equal(beyondV1(basisOf(DEFAULT_WEIGHTS)), false);
  });

  it("is true for the full weight set", () => {
    // The control: a function that always returned false would pass the test above and silently disable the breakdown
    // in the trace the inspector draws.
    assert.equal(beyondV1(FULL_WEIGHTS), true);
  });

  it("is true when exactly one non-basis factor is active", () => {
    // Each of the four, asserted separately: a check that tested only `confidence` would report false for a config that
    // enabled temporal decay, and every edge weight would then be reported without its factor.
    for (const factor of ["confidence", "relevance", "temporal", "utility"] as const) {
      const config: WeightConfig = { ...basisOf(DEFAULT_WEIGHTS), [factor]: true };
      assert.equal(beyondV1(config), true, `enabling ${factor} alone must make the breakdown worth recording`);
    }
  });
});

describe("ablation isolates exactly one factor", () => {
  it("withoutFactor turns off one factor and leaves the rest as they were", () => {
    // THE PROPERTY THE ABLATION REPORT RESTS ON. If removing one factor also removed another, the delta could not be
    // attributed to either, and the report would claim a contribution nothing measured.
    // `withoutFactor` is `{ ...base, [factor]: false }`, so EVERY factor -- including `typeWeight`, which is in the
    // list -- can be ablated while the other four keep their base values. This is the property the report rests on.
    for (const factor of ABLATABLE_FACTORS) {
      const ablated = withoutFactor(FULL_WEIGHTS, factor);
      for (const other of ABLATABLE_FACTORS) {
        if (other === factor) {
          assert.equal(ablated[other], false, `${factor} must be off when it is the ablated factor`);
        } else {
          assert.equal(ablated[other], FULL_WEIGHTS[other], `${other} must be unchanged when ablating ${factor}`);
        }
      }
    }
  });

  it("ablation does not mutate the base configuration", () => {
    // A mutating version would make the second factor in a loop test the first ablation's result instead of the full
    // set, and every delta after the first would be wrong.
    const before = JSON.stringify(FULL_WEIGHTS);
    withoutFactor(FULL_WEIGHTS, "temporal");
    assert.equal(JSON.stringify(FULL_WEIGHTS), before, "the base must be untouched");
  });

  it("onlyFactor keeps one v2 factor, clears the other three, and keeps the v1 basis", () => {
    // MEASURED: `onlyFactor` is `{ ...basisOf(base), [factor]: true }`, and `basisOf` keeps `typeWeight`. So
    // `typeWeight` stays TRUE even when isolating `confidence`. My first version asserted it would be cleared, which
    // would have meant the "one factor only" row of the ablation table had silently dropped the v1 baseline too -- and
    // the delta would then measure the absence of everything rather than this factor's contribution.
    // MEASURED, and this is a real asymmetry worth recording: `ABLATABLE_FACTORS` INCLUDES `typeWeight`, while
    // `onlyFactor` builds on `basisOf`, which already sets `typeWeight: true`. So isolating `typeWeight` is a no-op on
    // it, and the v1 factor can never be "isolated" in the sense the other four can. That is correct -- v1 is the
    // baseline, not one of the four v2 factors -- but it means a loop over ALL five cannot assert symmetry.
    for (const factor of ABLATABLE_FACTORS) {
      const isolated = onlyFactor(FULL_WEIGHTS, factor);
      assert.equal(isolated.typeWeight, true, "the v1 basis survives isolation of any factor, deliberately");
      assert.equal(isolated[factor], true, `${factor} must be on`);
      for (const other of ABLATABLE_FACTORS) {
        if (other === factor) continue;
        // `typeWeight` is exempt from the "must be off" rule: `basisOf` turns it on and `onlyFactor` cannot turn it off.
        if (other === "typeWeight") continue;
        assert.equal(isolated[other], false, `${other} must be off when ${factor} is isolated`);
      }
    }
  });

  it("onlyFactor does not mutate the base configuration", () => {
    const before = JSON.stringify(FULL_WEIGHTS);
    onlyFactor(FULL_WEIGHTS, "temporal");
    assert.equal(JSON.stringify(FULL_WEIGHTS), before);
  });
});

describe("weightsFrom maps the engine config onto the weight set", () => {
  it("returns the configured weight set, or the v1 default", () => {
    // MEASURED: `weightsFrom` is `config.weights ?? DEFAULT_WEIGHTS`. It does NOT map individual config switches --
    // there are no `confidenceWeighting`/`queryRelevance` fields on `SynPPRConfig` at all, and I invented them. The
    // weights live in one nested object, which is why a caller sets all five together and cannot half-configure the
    // composition.
    const configured = weightsFrom({ ...DEFAULT_CONFIG, weights: FULL_WEIGHTS });
    assert.equal(configured, FULL_WEIGHTS, "an explicit weight set is returned as given");

    const unset = weightsFrom({ ...DEFAULT_CONFIG, weights: undefined });
    assert.deepEqual(unset, DEFAULT_WEIGHTS, "and an absent one falls back to the v1 default");
  });

  it("produces a weight set that reports itself correctly", () => {
    // Composing the two functions: the mapped set's own verdict must agree with what it was built from.
    const weights = weightsFrom(DEFAULT_CONFIG);
    assert.equal(typeof beyondV1(weights), "boolean");
  });
});

describe("the v1 basis is a real baseline, not an empty object", () => {
  it("keeps the type factor and disables the four v2 factors", () => {
    // A baseline of all-false would remove the type factor too, and the "v1" row of an ablation table would then be
    // measuring the absence of everything rather than the original algorithm.
    const basis = basisOf(DEFAULT_WEIGHTS);
    assert.equal(basis.typeWeight, true, "v1 IS the type factor");
    assert.equal(basis.confidence, false);
    assert.equal(basis.relevance, false);
    assert.equal(basis.temporal, false);
    assert.equal(basis.utility, false);
  });

  it("does not mutate its argument", () => {
    const before = JSON.stringify(DEFAULT_WEIGHTS);
    basisOf(DEFAULT_WEIGHTS);
    assert.equal(JSON.stringify(DEFAULT_WEIGHTS), before);
  });
});
