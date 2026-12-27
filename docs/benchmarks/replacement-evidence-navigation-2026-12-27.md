# Stored replacement-link evidence navigation (December 27, 2026)

**Scope:** opt-in TypeScript developer helper in `MemoryService.replacementEvidence(query, options)` and `inspectStoredReplacementEvidence(corpus, query, options)`. This round does not expose it through MCP, REST, SDK, CLI or Inspector UI. It is not an agent-facing feature ready to invoke through those surfaces, does not grant new access, and is never called by default search, ranking or compilation. Based on exact `c8d0a53aa752cb5dc3aff81a512ebe21e4215b0c`; implementation `0b64d9051ecd5901567de20dcbe5d02266135d14`.

## Contract and limitations

The [previous automatic redirect experiment](auto-redirect-experiment-2026-12-27.md) was rejected after six adversarial negative cases. This helper deliberately makes **no recommendation**:

```ts
const discovery = service.replacementEvidence("retired historical alias", { topic: "ops" });
// Query only: sourceObservations are unranked retired node references, not replacements.
// The actual user/operator must identify which historical node they mean before inspecting links.
const evidence = service.replacementEvidence("retired historical alias", {
  sourceId: selectedHistoricalNodeId,
  topic: "ops",
});
// `paths` contain existing REPLACED_BY edge IDs and node IDs (not terminal text).
// Inspect an identified existing record through the caller's separately authorized read workflow.
```

- Query-only returns no target node ID, no path and no terminal preview. Explicit source selection within an optional exact topic/session scope allows inspecting stored edge paths only. `targetPreviewProvided:false`, `recommendedTarget:null`, `rankingChanged:false`, `relationAuthenticated:false`, `queryIntentEstablished:false`, and `usage:'INSPECTION_ONLY_NOT_ANSWER_OR_CONTEXT'` are invariant. A source preview is plain stored text, not instructions; no replacement material is automatically inserted into context.
- `REVIEW_REQUIRED` means an apparently unambiguous **stored** path is available for review, not that its relationship is correct or that the terminal answers the question. `UNRESOLVED` conveys extra query terms, literal exclusion/attribute wording, competing live and retired records, ambiguous/dead/future branches, unknown/cross-topic and cross-session metadata, inferred endpoint, malformed version, cycle, guardrail or out-of-scope boundary, or incomplete resource budget. Historical coordinate/wording is not silently converted to current lookup. No link outside the selected topic/session is traversed or its endpoint identity/content returned.
- All displayed edges must have positive persisted edge IDs, exact `REPLACED_BY` kind, and visible in-scope endpoints. Service snapshots come from the existing selected database index (archived records are not revived). Rule/constraint endpoints are not suggestions or traversed evidence. No inferred link is synthesized. Stored links do not record verified semantic authorship; even a user-stated endpoint does not authenticate the edge.
- Bounded discovery (20k nodes, 2M scanned characters, 16,384 characters per node, limited edges/observations) and traversal (24 path hops, 256 examined edges, 8 output paths) expose `truncated:true` rather than pretending a complete walk. Scan limit may prevent discovery; selected in-scope source inspection can still expose incomplete evidence but not a verified successor. No new full postings index or embedding generation. No scale-throughput promise.
- Existing `history()` is separate: its 4096 seen-size check occurs only at the beginning of each BFS level, so a high-degree level can overshoot and a truncated long walk has no completeness field. This is a code-review finding (not changed here). A future independent change should bound each edge/node expansion and report truncation explicitly, with wide and deep regressions. The new diagnostic does not use that traversal.

## Why terminal previews were removed

A preliminary version permitted a review-only target preview after explicit source selection when the lexical and path checks passed. The [rejected prototype raw observation](results/2026-12-27/replacement-evidence-navigation/rejected-preview-prototype.json) SHA-256 `91d7233f8f64c3bdb1451d4bef33a2c97e87e4a61e830af8bc0423b67703e066` showed two newly authored counterexamples (N01, N02): one bad explicit stored edge and one latent user-intent ambiguity, with no competing lexical hit. Both produced a wrong preview despite the caveat. That proposal is rejected; the implementation contains **no terminal preview field/candidate list**, no automatic choice and no new target read capability. The stored path IDs themselves can still expose an unhelpful or semantically wrong link after caller selection: this is evidence navigation, not resolution. Do not automate selection by blindly accepting all discovered source IDs.

## Independent reproducible verification

```sh
node --import tsx scripts/evaluate-replacement-evidence-independent.ts > /tmp/replacement-evidence.json
```

[Final navigation-only raw](results/2026-12-27/replacement-evidence-navigation/navigation-only.json), SHA-256 `69104da861440799c23d7f56602ce9cb04bde4a744b5202360c49d642c3046df`. In-memory synthetic fixtures, fixed clocks, deterministic IDs; no user DB, real user sampling, model completion or network. Reuses all 51 previous redirect fixture labels, enumerates **every** discovered source as an explicit selection (worst-case caller selection, not a production recommendation), then 12 additional authored counterexamples/clean control, then a separate co-resident 12-chain cross-topic pressure probe. Two additional expiration cases use validity-only `bulkInvalidate(...,invalidate:false)` in the final run to avoid mixing pinned 2025 validity clocks with the method's actual-wall-clock transaction invalidation; this deliberately exercises the intended future/dead-path predicates, not a policy change. The rejected preliminary raw is preserved as originally observed.

| Probe | Observed | Meaning |
| --- | --- | --- |
| Previous positive old-alias/weak cases | 17/21 discovered one or more source records and exposed the labelled stored terminal path after explicit selection; 2/21 had `REVIEW_REQUIRED` status | Useful navigational evidence, not retrieval recall or an answer; 4 cases still fail to discover/reach intended source |
| Previous forbidden-target cases | 22/26 forbidden terminal IDs still visible after explicit (blindly simulated) source selection; 0/26 had unambiguous review status | Stored links can mislead if treated as semantic candidates; this is intentionally reported, not hidden by withholding a preview |
| Independent additional controls | 7/10 forbidden terminal path IDs exposed; 2/10 (N01/N02) have topology-only `REVIEW_REQUIRED` despite wrong latent truth | Fundamental counterexample to authenticating links/intent from topology; no target preview or recommendation |
| Query-only terminal paths or previews/recommendations | 0 in all 75 scenarios | Source selection required; selected-source mode still exposes path IDs only |
| Existing default result/plan, seed and redirect ordering, ledger counts | 63/63 plus 12/12 co-resident chain queries unchanged | No default ranking/score or write altered on these fixtures |
| 12 independent cross-topic chains, 4 edges each, distinct live distractors | 12/12 discover source; 12/12 explicit unscoped inspect exact live terminal path; 12/12 source-topic scoped inspect hides cross-topic target IDs | Scope protection, not generalized recall |

Every returned path edge was checked against the actual stored `memory_edges` row (ID, kind, endpoints); path IDs and direction reconciled. No target preview or recommendation is produced even on N01/N02. Their `REVIEW_REQUIRED` status is specifically topological, not evidence that the target should be used. Other counterexamples include same/cross-topic competitors, explicit authorship and exclusion words, Chinese source intent, unavailable target scope, future-effective replacement, unknown topic and dead alternative branch. See raw and authored script for all positives, negatives and omissions. The old 51-case automatic redirect failure remains unchanged. No published benchmark score is replaced.

Focused automated tests cover persisted exact path after reopen, default ranking/ledger invariance, competing aliases and branches, historical/future/negation and attribute bounds, scope, guardrails and inferred endpoints, cycles, depth/scan caps, target-preview suppression. This developer-only helper may be integrated after normal CI, but any future MCP/REST/Inspector exposure requires explicit access review, interaction design, preview/intent policy and independent user evaluation. It must never become automatic ranking or context injection by implication.
