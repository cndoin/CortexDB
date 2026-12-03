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

Six systems, one corpus, one grader, **two fairness tiers**. Run with `npm run benchmark`.

**Corpus:** 6,520 facts · 250 four-stage chains · 1,700 edges · 5,000 distractors · **460 queries** (100 update, 200 multi-hop, 60 guardrail, 100 migration), deterministic under seed `0x5eed1234`.

The 20 guardrail rules are stated early and buried under **5,000 later turns spanning 83 hours** of corpus time — that is a checked property of the timeline, not of the source order. An earlier version emitted the rules first and then the distractors, so nothing followed them and the decay term never had to work; the rule text was fine and the test was empty.

Query counts are fixed, not incidental. An earlier version of this benchmark had **6** multi-hop queries, where a single unlucky case moves the mean by 17 percentage points. That is not a measurement. The corpus now validates its own invariants at generation time — unique answer per query, genuine zero lexical overlap on multi-hop chains, guarded burial, and a minimum sample size per kind — and throws rather than producing a corpus whose grader is wrong.

### Tier A — the fair comparison

Every system here knows about `invalidated_at` and refuses to return a superseded fact. The question: *given that everyone filters dead rows, does the graph traversal and the `REPLACED_BY` redirect add anything?* Denying the baselines that filter would manufacture a win rather than demonstrate one.

| System | R@5 | R@10 | NDCG@10 | MRR | Stale leak | Mean ms | p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| BM25-Filtered | 43.04% | 44.35% | 42.15% | 0.415 | 0.00% | **9.19** | **11.01** |
| TFIDF-Cosine-Filtered | 42.39% | 43.04% | 41.36% | 0.408 | 0.00% | 14.01 | 15.76 |
| Static-Graph-PPR-Filtered | 85.00% | 85.43% | 67.44% | 0.614 | 0.00% | 19.40 | 20.87 |
| **TC-SynPPR** | **96.30%** | **96.52%** | **73.40%** | **0.657** | 0.00% | 18.62 | 20.41 |

`Static-Graph-PPR-Filtered` deliberately keeps **identical** text representation and damping — only the temporal layer and the redirect are absent. Degrading it would make the comparison meaningless.

### Tier B — the real-world default (not a fair fight)

No bi-temporal state at all: rows are appended and nothing knows the old version died. This tier exists to **quantify** what staleness costs, because with Tier A alone every system leaks 0% and the metric is decorative.

| System | R@5 | R@10 | NDCG@10 | MRR | Stale leak | Stale share | Mean ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| BM25-Unfiltered | 41.96% | 42.17% | 29.47% | 0.254 | **32.83%** | 7.6% | 2.35 |
| Standard-Vector-RAG-Unfiltered | 41.96% | 42.39% | 30.17% | 0.262 | **32.61%** | 7.6% | 14.40 |

**An unfiltered store returns a superseded fact for one query in three.** Its NDCG collapses to ~30% because dead rows occupy the top slots and the live answer gets pushed down. This is reported as a *measurement, not a victory* — beating a system that cannot see invalidation proves nothing about the algorithm.

### By query kind (Recall@10)

| System | update<br/>n=100 | multihop<br/>n=200 | migration<br/>old vocab<br/>n=50 | migration<br/>control<br/>n=50 | guardrail<br/>n=60 |
|---|---:|---:|---:|---:|---:|
| BM25-Filtered | 100.0% | 0.0% | 18.0% | 100.0% | **75.0%** |
| TFIDF-Cosine-Filtered | 100.0% | 0.0% | 6.0% | 100.0% | **75.0%** |
| Static-Graph-PPR-Filtered | 100.0% | 75.0% | **100.0%** | 100.0% | 71.7% |
| **TC-SynPPR** | 100.0% | **100.0%** | **100.0%** | 100.0% | 73.3% |
| BM25-Unfiltered | 100.0% | 0.0% | 0.0% | 100.0% | 73.3% |
| Standard-Vector-RAG-Unfiltered | 100.0% | 0.0% | 0.0% | 100.0% | 75.0% |

The **migration split** is the important detail. Both halves ask about the same live fact:

- **old vocab** names *only retired words*. The live answer contains none of them, so it is lexically unreachable — BM25 gets 18%, TF-IDF 6%, both unfiltered stores 0%. Only a system that follows `REPLACED_BY` from the dead vocabulary reaches it.
- **control** asks the same question in the *new* words. Everyone scores 100% here. Reporting a single combined "migration" number would let that control success hide the real failure.

The **multi-hop** row is the other half of the argument. A three-hop causal chain is asked about by its *symptom*; the answer mentions none of those words. Lexical retrieval scores **0.0% over 200 queries**. A graph gets 75%. Only a graph with typed causal edges reaches the terminal fact every time.

### Where CortexDB loses

Stated plainly, because a benchmark that only reports wins is marketing:

- **Guardrail recall: TC-SynPPR loses to BM25-Filtered**, 73.3% vs 75.0% over 60 queries. BM25's exact-phrase matching is genuinely good at finding "never do X" rules — slightly better than the walk here. The `(1 + μ)` boost is not enough to close it.
- **Latency.** BM25 is 2× faster (9.19 ms vs 18.62 ms). Inherent: an inverted index is a lookup, a PageRank walk is 20 sparse matrix-vector products. This would matter for a high-QPS autocomplete; an agent's memory is called a handful of times per task.
- **Multi-hop NDCG is 50.0%** despite 100% recall, and **MRR is 0.333** — the walk finds the right fact, but often at position 2 or 3, because intermediate nodes on the chain carry real mass too. Reported, not smoothed away.
- **Migration old-vocab is a TIE with Static-Graph-PPR-Filtered**, both at 100%. The blank transition row on an invalidated node plus a live successor already routes correctly in that baseline, so this corpus does not separate the two. The redirect still matters for the plain graph walk (BM25 and vector both fail), but it is not the deciding feature here. Reported as `tie`, not as a win.
- **"TFIDF-Cosine-Filtered" is not a dense encoder.** There is no LLM API key in this environment, so it is a deterministic sparse TF-IDF cosine over word unigrams, bigrams and character trigrams. It is a *weaker* stand-in for a real embedding model, and a real one would score better on the control cases — though it still would have no mechanism to follow a rename.

---

## Quick start

```bash
npm install
npm run benchmark      # writes BENCHMARK_RESULTS.json + .md
npm test               # 89 unit tests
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

89 unit tests and 12 Playwright tests. They assert **properties**, not fixtures:

- An invalidated node is never in the output ranking, **but can still seed a query** — the two halves of the redirect, which must hold simultaneously or the migration case silently degrades to "filter dead rows".
- Total mass is preserved at 1.0 across iterations, including dangling redistribution.
- `REPLACED_BY` sends **all** of an invalidated node's mass to its successor, and never to another corpse.
- A correction undoes to *exactly* the prior state — rollback replays recorded operations in reverse.
- The compiled context **never** exceeds its budget, swept across 14 budget sizes from 10 to 2,000 tokens.
- An unrelated guardrail does not outrank the fact that was asked for (this was a real bug; the regression test is named after it).
- **The corpus validates itself with 24 tests, four of which are negative:** they mutate a valid corpus and assert the validator *catches* it — a leaked multi-hop term, a two-answer query, duplicate graded content, a too-small sample. A validator that always returns `[]` would pass a naive test suite and protect nothing.
- **Cross-tier separation is asserted through the API**, not by scraping the table: Tier B must have a non-zero stale-leakage figure while every Tier A system is exactly 0. If that invariant ever breaks, the "stale leakage" column has gone back to being decorative.

```
tests 89 · pass 89 · fail 0
e2e   12 · pass 12 · fail 0
```

---

## Things that are honestly not done

- **No real embedding model.** See the note in the benchmark section. The vector baseline is sparse and weaker than a dense encoder.
- **Token counts are estimated.** `⌈latin/3.6⌉ + wide_chars` with CJK/Hangul/Kana counted as one token each. No tokenizer is installed; the estimate deliberately over-counts Latin text.
- **Convergence is not always reached in 20 iterations.** The spec's `maxIterations: 20` and `tolerance: 1e-6` are mutually unreachable for a concentrated seed: the $(1-d)p$ term re-injects the same mass every iteration, so the step bottoms out near $0.15\|p\|$ — measured at $\approx 0.0775$. The solver reports `converged: false` with the real residual rather than asserting success. The ranking is stable; the flag is truthful.
- **Guardrail precision is not solved.** TC-SynPPR loses this one by 1.7 points over 60 queries. The `(1 + μ)` boost is relative to the node's own mass, which stops an irrelevant rule hijacking the top rank but does not make a genuinely relevant rule beat exact-phrase matching. A larger $\\mu$ would fix the benchmark and re-break the unrelated-guardrail case; the tradeoff has not been resolved.
- **Migration old-vocab does not separate TC-SynPPR from Static-Graph-PPR.** Both reach 100%. That baseline's blank transition row for a dead node with a live successor already routes correctly on this corpus, so the redirect is *not* what distinguishes them here — it is what distinguishes both from every lexical and vector system, which score 0–18%. The corpus would need a longer rename chain or a competing live neighbour to separate them, and it does not have one.
- **The benchmark is synthetic.** It measures behaviour on a problem with known properties, not on anyone's real memory. A real distribution would have messier chains, ambiguous subjects, and facts that are partly true — none of which are modelled.
- **SQLite is single-writer.** WAL helps concurrent readers, but this is not a distributed system and does not pretend to be.
- **No authentication on the REST API.** It binds loopback only and is meant for local inspection.

---

## Layout

```
src/engine/     types, TF-IDF text layer, TC-SynPPR, context compiler
src/storage/    SQLite store with bi-temporal + commits, MemoryService
src/mcp/        MCP stdio server
src/benchmark/  corpus generator + validator, six retrievers, runner, CLI
app/            Next.js inspector (5 API routes + 5 panels)
tests/          engine + storage + corpus unit tests
e2e/            Playwright
scripts/        diagnostics used to find the bugs described below
```

`scripts/` is kept on purpose. Every file in it is a measurement that disproved a guess — the seed collapse, the corpus aliasing bug, the guardrail boost, the residual mismatch. Deleting them would hide how the current behaviour was arrived at.

---

## Post-mortem: the bugs the benchmark found

The benchmark was written to test the algorithm. It mostly found bugs in the benchmark, the corpus, and my own text layer — which is the useful outcome and worth recording.

**1. A recency floor that drowned lexical evidence.** The seed vector added `0.05 × w_i` to *every* node as a tie-breaker. Over 844 nodes that floor was applied to all of them, L1 normalisation scaled the real signal down, and a query whose answer shared little vocabulary lost to unrelated but recent nodes. Recall collapsed to **8.41%**. Fixed by removing the floor entirely and pruning seeds to the top candidates.

**2. Dead nodes could not be seeded.** With `w_i` used for seeding, an invalidated node scored 0 and the query never landed on it — so the `REPLACED_BY` redirect could never fire. The mechanism was implemented and unreachable. Fixed by splitting `activityWeight` (ranking, zeroes dead nodes) from `seedWeight` (seeding, keeps them reachable).

**3. Age could overturn relevance.** Multiplying similarity by the full decay meant a fact written sixteen days later beat the one the query actually named. "billing rate limit" lost to "gateway rate limit" purely on recency. Fixed by compressing the seed decay to `0.5 + 0.5√w`, so recency breaks ties instead of deciding them.

**4. The corpus aliased its own answers.** Two independent bugs. First, several chains shared `(service, config)` pairs, so one query had many valid answers while the grader accepted one. Then, even with unique pairs, the *config name* alone was shared by ~15 chains, so a query naming only the config matched all of them near-equally and the newest won. Both produced numbers that looked like algorithm failures and were measurement failures. Fixed by making every `(qualifier, parameter)` pair unique.

**5. Plain Jaccard collapsed distinct facts.** Two memories sharing a sentence template ("The X procedure was revised after the Nth incident: it now requires…") scored 0.83 similarity and one was discarded, though the differing words carried all the meaning. Fixed with inverse-frequency weighting inside the compiler, where boilerplate counts for little and the subject counts for a lot.

A sixth was found by looking at a screenshot rather than by a test: the inspector displayed a residual curve ending at `1.7e-6` beside a reported residual of `7.75e-2`. `explain()` had been recomputing the trace from already-normalised seeds. Fixed by recording frames inside `solve()` so the curve is by construction the run that produced the ranking.

### Six more, found when the sample sizes were expanded

Every one of these was invisible at 6–16 samples and became obvious at 200.

**7. A migration question that named the subject.** The old-vocabulary question was originally *"How is the compliance archive configured through the events bucket?"* — and "compliance archive" appears verbatim in the **live** fact. A lexical retriever therefore found the correct answer without ever following the rename. The migration test would have measured nothing while looking like it measured everything. Fixed by naming *only* retired vocabulary in the question, and enforced by an invariant that the live fact may share no content term with it.

**8. A tie reported as a win.** The verdict used `mine >= bestOther`. When `migration_old_vocab` came out 100% for both TC-SynPPR and the static baseline, the table printed **WIN** with a margin of 0.00. A zero margin is not a win. Fixed with a three-state `outcome: win | tie | loss` and an explicit tie branch in both the CLI and the UI.

**9. A margin in the wrong units.** By-kind metrics are fractions while the summary metrics are percentage points. The verdict scaled one and not the other, so a **25-point** gap on multi-hop printed as `0.25` — which reads as a near-tie in the table. Fixed by scaling at the comparison site.

**10. Guardrails that were never buried.** The rules were emitted before the distractors, so they were the *newest* facts in the timeline with nothing after them — the exact opposite of "learned early, then buried under months of work". The rule text and the query set were both fine; the timeline made the test vacuous, and `last_activated_at` reads the timeline. Found by adding an invariant that asserts ≥100 turns follow the last rule, which immediately reported **0**. With the ordering corrected, the rules now sit under 5,000 later turns across 83 corpus hours.

Four of the ten were cases where the instrument was lying, not the thing being measured. Checking that the benchmark *can* fail was worth more than the benchmark.

---

## License

MIT
