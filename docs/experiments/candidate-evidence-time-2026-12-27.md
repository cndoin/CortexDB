# Candidate evidence date boundary: independent reproduction and focused repair

Frozen candidate baseline: 22e77b5aea9a6c4a2153fb5e6339b20e72678828. With the actual shared `memory_manage` handlers, synthetic SQLite store and fixed clock 2026-03-03T00:00:00Z, the old implementation accepted caller-controlled impossible evidence date and interpreted zone-less clocks differently across host locations:

| Host TZ | Caller evidence `at` | Actual baseline review result |
|---|---|---|
| UTC | 2026-02-30T00:00:00Z | approved; +1 memory commit |
| Asia/Shanghai | 2026-02-30T00:00:00Z | approved; +1 memory commit |
| UTC | 2026-03-03T01:00:00 | refused as future |
| Asia/Shanghai | 2026-03-03T01:00:00 | approved; +1 memory commit |

The narrow change validates the original evidence timestamp with the existing strict `canonicalInstant` before converting to epoch milliseconds. It retains omitted-time behavior, error text, valid absolute offset/date-only inputs and the existing approval rules. No historical records were rewritten or reinterpreted by this repair.

Three focused tests passed: the direct fixed-clock reproduction now rejects both malformed submission and approval evidence without adding a memory commit, while valid UTC/offset/date inputs still work; two actual stdio MCP subprocess tests independently use UTC and Asia/Shanghai and verify both bad public operations fail, normal approval succeeds, and exactly the expected new commit persists.

```sh
node --import tsx --test tests/candidate-evidence-time.test.ts
```

## Remaining boundaries (not changed in this patch)

- Legacy stored times are still read by permissive `toMillis`; the strict caller-input change is not a claim of full historical data revalidation.
- Graphiti/Zep and Mem0 converters previously apply `Date.parse` before canonicalization, losing evidence of impossible dates. Native portability imports accept existing legacy timestamp strings and should have an independently designed compatibility/validation path. No such import change is bundled here.
- The TypeScript SDK's old write-receipt validation still uses `Date.parse`; changing receipt compatibility merits separate old-server and damaged-response tests.
- The opt-in stored replacement link diagnostic is inspection only; existing persisted bad times and unauthenticated relationship authorship preclude interpreting a unique path as a verified recommendation.
