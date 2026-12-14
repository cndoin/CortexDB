# Beta memory integrity candidate

Base: `65447b7a0a3779c99297ca71d13d5bd07b3f5000`. This is a development candidate, not a released version.

## Scope
- Refuse ambiguous second successors on normal writes; the caller must replace the current head instead.
- Read cycle checks from persisted transactional state, refresh snapshots after local and external writes, and detect equal-count graph/index divergence.
- Rebuild atomically, repair edge-only rollback, index upsert links, and reject ambiguous imports/merges.
- Six targeted regression cases are added. The repository CI is the authoritative integration gate.

## Compatibility and limits
The single-successor schema is retained. Existing ambiguous legacy graphs need explicit reconciliation; rebuild reports skipped edges, never claims that the underlying conflicting graph is healthy. The stricter write/import contract is intentional. No benchmark improvement, formal proof, long-running stability claim, npm publication, or GitHub release is asserted here.

## Selective dense retrieval
A bounded exact scope path (at most 512 dimension-compatible eligible vectors) avoids building or consulting HNSW when the filter is sufficiently selective, including installations without USearch. The scan stops early for broad filters. Native index snapshots are keyed by vector dimension. The existing benchmark gains a 1% selectivity case; this candidate reports no measured speedup or recall change until execution. This is motivated by filter-aware planning (ACORN, https://arxiv.org/abs/2403.04871), not an implementation of ACORN or PathSeer. Cache invalidation follows SQLite data_version semantics (https://sqlite.org/pragma.html#pragma_data_version). 

## Retrieval evidence and local graph bounds
The candidate uses one strongest RRF contribution per path/candidate, separates protected ordering from the evidence score used for answerability, treats semantic-only lexical misses as weak leads, and enforces positive local node budgets on seed and inclusion nodes. Zero retains legacy seed-only semantics. Feedback reorders paths after changing weights. These are correctness changes, not evidence of improved public benchmark scores. Added four regression tests; full evaluation remains pending.

## Evidence and embedding integrity
Live candidate promotion counts distinct, fresh evidence references rather than repeated submissions. HTTP embedding responses enforce valid batch index alignment, finite nonzero Float32 vectors, full-body request timeout and no redirects. Endpoint/model/dimension cache identities are isolated; existing HTTP embedding caches will be rebuilt. These changes do not prove factual validity of evidence references or any multilingual quality improvement. Five additional regression tests added.

## Experimental adaptive graph profile
Enable `CORTEXDB_ADAPTIVE_GRAPH=1` (or `ServiceOptions.config.adaptiveGraph`) to select intent-dependent graph factors in routed retrieval. Explicit weights override it; the default remains the existing baseline. The destination confidence term can actually distinguish alternative outgoing edges, unlike a source-only scalar that cancels under positive row normalization. This is a ranking prior, not proof of causal validity. Transition cache keys now include numeric utility/temporal parameters and confidence basis. Three regression cases added. This profile must be compared on held-out datasets before changing defaults.
