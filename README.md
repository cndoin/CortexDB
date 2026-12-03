# CortexDB

**A deterministic AI memory engine, powered by TC-SynPPR (Temporal-Causal Synaptic Personalized PageRank).**

An agent's memory is not a document store. Facts get *corrected*, vocabularies *migrate*, and chains of causation carry meaning that no single sentence contains. CortexDB is built around three claims about that problem, plus a benchmark that tries honestly to falsify them.

<p align="center">
  <img src="screenshots/inspector-graph.png" alt="CortexDB inspector showing a graph walk" width="880">
</p>

---

## The three claims

### 1. A correction is an interval, not an overwrite

Every fact carries `valid_from` and `invalidated_at`. Superseding a fact does **not** delete it: the old row keeps an end bound, and a `REPLACED_BY` edge points at the current truth.

This is not sentimentality about history. It is what makes stale-fact leakage a *measurable quantity* instead of an invisible one. A store that silently overwrites cannot tell you whether it answered with a fact that stopped being true three weeks ago — it has no record that the fact ever existed.

$$
\text{live}(n, t) = \begin{cases} 1 & \text{if } \text{invalidated\_at}(n) = \varnothing \ \lor\ t < \text{invalidated\_at}(n) \\ 0 & \text{otherwise} \end{cases}
$$

### 2. Recency matters, but not equally for every fact

$$
w_i = \mathbb{1}\!\left[\text{invalidated}_i = \varnothing\right] \cdot \alpha_i \cdot \left(0.15 + 0.85 \cdot e^{-\Delta t_i / \left(\tau_0 (1 + \gamma \ln(1 + c_i))\right)}\right)
$$

| symbol | meaning | default |
|---|---|---|
| $\alpha_i$ | source authority: `USER_STATED` → 1.0, `AI_INFERRED` → 0.6 | — |
| $\Delta t_i$ | seconds since last activation | — |
| $\tau_0$ | base timescale | 3600 s |
| $\gamma$ | validation stretch | 0.35 |
| $c_i$ | times this fact has been reconfirmed | — |

Two details are load-bearing:

- **The $0.15$ floor.** Decay approaches 15% of authority, never zero. A fact that is merely *old* must stay reachable; old is not the same as wrong.
- **$\ln(1 + c_i)$.** Reconfirmation extends the timescale logarithmically — diminishing returns, not immortality.

### 3. A rename must be walkable

This is the piece that earns its keep, and the one I got wrong first.

If "the events bucket" is renamed to "the audit stream", a user who has not seen the rename asks with the **old** words. A lexical or vector retriever then does one of two bad things: returns the dead fact, or returns nothing at all. Filtering dead rows is not a fix — it converts a wrong answer into a missing one.

TC-SynPPR splits "where does the query enter the graph" from "what may I show the user":

- An invalidated node **can be seeded**, so stale vocabulary still lands on it.
- ALL of its outgoing transition mass is then routed along `REPLACED_BY` to the live successor.
- It is **never returned** — the output ranking applies $w_i = 0$ to it.

$$
M_{ij} = \begin{cases} \dfrac{\phi(\text{kind}(i \to j))}{\sum_{k} \phi(\text{kind}(i \to k))} & \text{live } i \\[6pt] \mathbb{1}\!\left[j = \text{redirect}(i)\right] & \text{invalidated } i \text{ with a live successor} \end{cases}
$$

Causal edge weights $\phi$: `CAUSED_BY` 1.0, `SUPPORTS` 1.0, `CONSTRAINED_BY` 1.5, `REPLACED_BY` 2.0.

The walk itself is damped power iteration:

$$
r^{(t+1)} = (1 - d)\,p + d\,M\,r^{(t)}, \qquad d = 0.85
$$

---

## Architecture

```mermaid
flowchart TB
    subgraph clients["Clients"]
        MCP["MCP client<br/>(Claude Code, Codex, DSH)"]
        UI["Web Inspector<br/>(Next.js)"]
        CLI["Benchmark CLI"]
    end

    subgraph surface["Surfaces"]
        SRV["MCP stdio server<br/>7 tools"]
        API["REST routes<br/>5 endpoints"]
    end

    subgraph svc["MemoryService"]
        direction TB
        UP["upsert / recordCausal<br/>reinforce / rollback"]
        QR["query / compileContext<br/>explain / timeline"]
    end

    subgraph engine["TC-SynPPR engine"]
        direction TB
        IDX["Corpus index<br/>TF-IDF + IDF table"]
        SEED["Seed vector<br/>similarity × compressed decay"]
        TRANS["Transition matrix<br/>φ weights + REPLACED_BY redirect"]
        PPR["Power iteration<br/>d=0.85, ≤20 iters"]
        COMP["Context compiler<br/>hard token ceiling"]
    end

    subgraph store["SQLite (WAL)"]
        direction TB
        NODES[("memory_nodes<br/>bi-temporal")]
        EDGES[("memory_edges<br/>typed, weighted")]
        FTS[("memory_fts<br/>FTS5 porter")]
        COMMITS[("memory_commits<br/>+ commit_ops")]
    end

    MCP --> SRV
    UI --> API
    CLI --> QR
    SRV --> UP
    SRV --> QR
    API --> UP
    API --> QR

    UP --> NODES
    UP --> EDGES
    UP --> COMMITS
    QR --> IDX --> SEED --> TRANS --> PPR
    QR --> COMP

    NODES -.-> IDX
    EDGES -.-> TRANS
    COMMITS -.->|rollback replays ops| NODES

    style engine fill:#12161f,stroke:#2f6fd0,color:#d7e0ee
    style store fill:#12161f,stroke:#1f2633,color:#d7e0ee
    style svc fill:#0f141c,stroke:#1f2633,color:#d7e0ee
```

---

## Benchmark

Four systems, one corpus, one grader. Run with `npm run benchmark`.

**Corpus:** 5,844 facts · 208 four-stage chains · 620 causal edges · 226 queries · 5,000 distractors, deterministic under seed `0x5eed1234`.

The fairness rules are enforced in code, not promised in prose: same corpus, same queries, same $k{=}10$, same injected clock, same grader. `Static-Graph-PPR` deliberately keeps **identical** text representation and damping — only the temporal layer and the redirect are absent. Degrading it would make the comparison meaningless.

| System | Recall@10 | NDCG@10 | Stale leak | Mean ms | p95 ms |
|---|---:|---:|---:|---:|---:|
| BM25-FTS5 | 94.25% | 94.03% | 0.00% | **8.43** | **9.69** |
| Vector-Cosine | 95.13% | 94.34% | 0.00% | 13.78 | 14.80 |
| Static-Graph-PPR | 98.23% | 97.62% | 0.00% | 17.55 | 19.26 |
| **TC-SynPPR** | **100.00%** | **98.29%** | 0.00% | 16.84 | 18.24 |

### By query kind (Recall@10)

| System | update | multihop | migration | guardrail |
|---|---:|---:|---:|---:|
| BM25-FTS5 | 100.0% | 0.0% | 56.3% | 100.0% |
| Vector-Cosine | 100.0% | 16.7% | 62.5% | 100.0% |
| Static-Graph-PPR | 100.0% | 33.3% | 100.0% | 100.0% |
| **TC-SynPPR** | **100.0%** | **100.0%** | **100.0%** | **100.0%** |

The `multihop` row is the whole argument. A three-hop causal chain is asked about by its *symptom*; the answer mentions none of those words. Lexical retrieval scores 0%. A graph gets further. Only a graph with typed causal edges reaches the terminal fact every time.

### Where CortexDB loses

Stated plainly, because a benchmark that only reports wins is marketing:

- **Latency.** BM25 is 2× faster (8.43 ms vs 16.84 ms). This is inherent: an inverted index is a lookup, a PageRank walk is 20 sparse matrix-vector products. The gap would matter for a high-QPS autocomplete; it does not matter for an agent's memory, which is called a handful of times per task.
- **NDCG on multi-hop is 0.417** despite 100% recall. The walk finds the right fact, but not always at position 1 — intermediate nodes on the chain also carry real mass. Reported in `BENCHMARK_RESULTS.json`, not smoothed away.
- **Stale leakage is 0.00% for all four systems**, so that column does not discriminate. The baselines were given the same `invalidated_at` filter, which is the honest choice: denying them it would have manufactured a win. The migration row is where the difference actually shows up.
- **"Vector-Cosine" is not a dense encoder.** There is no LLM API key in this environment, so it is a deterministic sparse TF-IDF cosine over word unigrams, bigrams and character trigrams. It is a *weaker* stand-in for a real embedding model, and a real one would score better on `migration` — though it would still have no mechanism to follow a rename.

---

## Quick start

```bash
npm install
npm run benchmark      # writes BENCHMARK_RESULTS.json + .md
npm test               # 65 unit tests
npm run typecheck      # tsc --noEmit, zero errors
npm run dev            # inspector on http://127.0.0.1:3100
```

### Use it as an MCP server

```jsonc
// claude_desktop_config.json / .mcp.json / equivalents
{
  "mcpServers": {
    "cortexdb": {
      "command": "npx",
      "args": ["tsx", "/absolute/path/to/CortexDB/src/mcp/server.ts"],
      "env": { "CORTEXDB_PATH": "/absolute/path/to/cortexdb.db" }
    }
  }
}
```

| Tool | What it does |
|---|---|
| `memory_upsert` | Store a fact; `replaces` invalidates predecessors and wires `REPLACED_BY` |
| `memory_record_causal` | Link two facts with a typed causal edge |
| `memory_compile_context` | Token-bounded XML fragment, guardrails reserved first |
| `memory_reinforce` | Raise `validation_count`, strengthen co-activated edges |
| `memory_rollback` | Exact undo by replaying commit ops in reverse |
| `memory_log` | Commit history, newest first |
| `memory_rollback_preview` | What a rollback *would* change, changing nothing |

The tool descriptions state what the engine **cannot** do. `memory_reinforce` says so explicitly: the engine cannot distinguish a task that succeeded from an agent that believes it succeeded, so reinforcing a wrong answer entrenches the wrong answer.

---

## The Inspector

Six panels, each reading real engine state — nothing is fabricated at render time.

<p align="center">
  <img src="screenshots/inspector-context.png" alt="Context compiler" width="880">
</p>

| Panel | Shows |
|---|---|
| **Graph walk** | Ranked memories with `via` provenance, seed vector, the `REPLACED_BY` redirects that fired with their transferred energy, and the per-iteration residual curve |
| **Context compiler** | The exact XML handed to the model, block-by-block token accounting, and the omissions |
| **Bi-temporal** | Live vs superseded, with each fact's activity weight and every typed edge with its $\phi$ |
| **Commits** | Hash, message, operation count, and one-click rollback |
| **Benchmark** | The measured table, by-kind breakdown, and the runner's own verdict — including the losses |

---

## What is in the tests

65 unit tests and 11 Playwright tests. They assert **properties**, not fixtures:

- An invalidated node is never in the output ranking, **but can still seed a query** — the two halves of the redirect, which must hold simultaneously or the migration case silently degrades to "filter dead rows".
- Total mass is preserved at 1.0 across iterations, including dangling redistribution.
- `REPLACED_BY` sends **all** of an invalidated node's mass to its successor, and never to another corpse.
- A correction undoes to *exactly* the prior state — rollback replays recorded operations in reverse.
- The compiled context **never** exceeds its budget, swept across 14 budget sizes from 10 to 2,000 tokens.
- An unrelated guardrail does not outrank the fact that was asked for (this was a real bug; the regression test is named after it).

```
tests 65 · pass 65 · fail 0
e2e   11 · pass 11 · fail 0
```

---

## Things that are honestly not done

- **No real embedding model.** See the note in the benchmark section. The vector baseline is sparse and weaker than a dense encoder.
- **Token counts are estimated.** `⌈latin/3.6⌉ + wide_chars` with CJK/Hangul/Kana counted as one token each. No tokenizer is installed; the estimate deliberately over-counts Latin text.
- **Convergence is not always reached in 20 iterations.** The spec's `maxIterations: 20` and `tolerance: 1e-6` are mutually unreachable for a concentrated seed: the $(1-d)p$ term re-injects the same mass every iteration, so the step bottoms out near $0.15\|p\|$ — measured at $\approx 0.0775$. The solver reports `converged: false` with the real residual rather than asserting success. The ranking is stable; the flag is truthful.
- **SQLite is single-writer.** WAL helps concurrent readers, but this is not a distributed system and does not pretend to be.
- **No authentication on the REST API.** It binds loopback only and is meant for local inspection.

---

## Layout

```
src/engine/     types, TF-IDF text layer, TC-SynPPR, context compiler
src/storage/    SQLite store with bi-temporal + commits, MemoryService
src/mcp/        MCP stdio server
src/benchmark/  corpus generator, four retrievers, runner, CLI
app/            Next.js inspector (6 API routes + 5 panels)
tests/          engine + storage unit tests
e2e/            Playwright
scripts/        diagnostics used to find the bugs described below
```

`scripts/` is kept on purpose. Every file in it is a measurement that disproved a guess — the seed collapse, the corpus aliasing bug, the guardrail boost, the residual mismatch. Deleting them would hide how the current behaviour was arrived at.

---

## Post-mortem: the five bugs the benchmark found

The benchmark was written to test the algorithm. It mostly found bugs in the benchmark, the corpus, and my own text layer — which is the useful outcome and worth recording.

**1. A recency floor that drowned lexical evidence.** The seed vector added `0.05 × w_i` to *every* node as a tie-breaker. Over 844 nodes that floor was applied to all of them, L1 normalisation scaled the real signal down, and a query whose answer shared little vocabulary lost to unrelated but recent nodes. Recall collapsed to **8.41%**. Fixed by removing the floor entirely and pruning seeds to the top candidates.

**2. Dead nodes could not be seeded.** With `w_i` used for seeding, an invalidated node scored 0 and the query never landed on it — so the `REPLACED_BY` redirect could never fire. The mechanism was implemented and unreachable. Fixed by splitting `activityWeight` (ranking, zeroes dead nodes) from `seedWeight` (seeding, keeps them reachable).

**3. Age could overturn relevance.** Multiplying similarity by the full decay meant a fact written sixteen days later beat the one the query actually named. "billing rate limit" lost to "gateway rate limit" purely on recency. Fixed by compressing the seed decay to `0.5 + 0.5√w`, so recency breaks ties instead of deciding them.

**4. The corpus aliased its own answers.** Two independent bugs. First, several chains shared `(service, config)` pairs, so one query had many valid answers while the grader accepted one. Then, even with unique pairs, the *config name* alone was shared by ~15 chains, so a query naming only the config matched all of them near-equally and the newest won. Both produced numbers that looked like algorithm failures and were measurement failures. Fixed by making every `(qualifier, parameter)` pair unique.

**5. Plain Jaccard collapsed distinct facts.** Two memories sharing a sentence template ("The X procedure was revised after the Nth incident: it now requires…") scored 0.83 similarity and one was discarded, though the differing words carried all the meaning. Fixed with inverse-frequency weighting inside the compiler, where boilerplate counts for little and the subject counts for a lot.

A sixth was found by looking at a screenshot rather than by a test: the inspector displayed a residual curve ending at `1.7e-6` beside a reported residual of `7.75e-2`. `explain()` had been recomputing the trace from already-normalised seeds. Fixed by recording frames inside `solve()` so the curve is by construction the run that produced the ranking.

Two of these (`#4`, `#6`) were cases where the instrument was lying, not the thing being measured. Checking that the benchmark can fail was worth more than the benchmark.

---

## License

MIT
