# ADR-0003: INFEASIBLE over a silently dropped guardrail

**Status:** accepted

## Context

The context compiler has to fit a set of facts into a token budget. When the budget is smaller than the content, something
must be cut. The natural ordering is by value: drop the least useful items first, keep the answer, and if the budget still
does not fit, truncate the rest.

Guardrail facts (constraints the user set: "never run destructive migrations", "always use the staging bucket") sit in
that same corpus, and if they are ranked by the same value function they can be **dropped like any other fact** — which
means the agent would be handed a context that has quietly lost the rule it was supposed to obey.

The failure is invisible in the response: the caller gets a well-formed, shorter context and no indication that a rule was
removed. An agent cannot report that it broke a constraint it was never given.

## Decision

Guardrails are a protected tier. The compiler drops in this order: duplicates, low-ranked facts, mid-ranked facts,
high-ranked facts, and **only then** guardrail text. If the guardrails themselves exceed the ceiling, the compiler does not
truncate them. It returns:

- `verdict: "INFEASIBLE"`
- a `deficit` figure — a **lower bound** on how many more tokens are needed to deliver one rule
- the rules named, so the caller can see what did not fit

A rule is never dropped quietly.

### The deficit is a lower bound, and that is a correction

The first implementation of this record's own claim was wrong, and measurement found it. The deficit was computed as

```ts
deficit: Math.max(candidate.responseTokens, maxTokens + 1) - maxTokens + 1
```

which, whenever the candidate *fit*, evaluates to `maxTokens + 1 - maxTokens + 1` — **exactly 2, regardless of content**.
Measured against two rule sets of very different lengths, it reported 2 in both cases while the real shortfalls were **34**
and **102** tokens. A caller who raised the ceiling by 2, as the message advised, got the same `INFEASIBLE` result: advice
that cannot be acted on is worse than no advice, because it looks like guidance.

It now probes for the lowest ceiling that packs a rule, by doubling and then bisecting. That figure is a genuine lower
bound rather than the exact threshold — the packing path also tries five reduced content budgets that the probe does not
model, so the real threshold can sit above it (measured: probe 151, actual 184). The message therefore says "at least N"
and the number is documented as a bound. Claiming the exact threshold would require probing the whole packing path, which
would recurse into the very function being probed.

**What made this worth an ADR rather than a commit message:** the wrong figure was *plausible*. It was a token count in
the right units, it changed when the budget changed, and it appeared in a message that read like guidance. Nothing about it
looked broken until two rule sets were compared side by side.

## Consequences

**Makes easy:** a caller can trust that a successful compilation contains every guardrail. The failure mode is a distinct
verdict with a number to act on, rather than a plausible-looking answer.

**Makes hard:** a caller must handle a verdict that is not success. `INFEASIBLE` is not an error in the transport sense —
the request was valid — so a client that treats every non-200 body as success will silently proceed with no context. This
is why the Python SDK documents `verdict` as a **five-valued** field rather than a boolean: `ALLOW`, `DENY`,
`UNDECIDED`, `INFEASIBLE` and success are different outcomes and a two-way branch loses three of them.

**Checked by:** `tests/compiler-v2.test.ts` (drop order; the guardrail-only `INFEASIBLE` path; that the deficit responds to
rule length rather than being constant; and that the ceiling the deficit names is at or below the real threshold),
`tests/guardrail-patterns.test.ts` (rules are never silently removed), and the Python SDK's documented traps in
`sdk/python/README.md`.

## Rejected alternatives

**Truncate guardrails last but still truncate.** Keeps every compilation successful, and produces a context that violates
a rule the user set. Rejected because "success" would then mean "all the rules that fit", which the caller cannot see.

**Refuse the request with a 400.** The request was well formed; the *content* does not fit. A 400 tells the caller to fix
their payload, and there is nothing wrong with it — they need a bigger budget or fewer rules. The distinction between
"your request is wrong" and "your budget is too small" is what the two different verdicts preserve.

**Summarise the guardrails to make them fit.** This is the most seductive option and the worst: a paraphrase of "never
run destructive migrations" is not that rule. A summarised constraint has lost the exact wording that makes it checkable.
