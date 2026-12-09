# ADR-0004: The guardrail is injected into every route, unconditionally

**Status:** accepted

## Context

Retrieval is a ranking problem, and a guardrail is a fact like any other: it can rank low. If the rules that constrain an
action reached the context only when they scored well, then a query phrased in an unusual way would silently produce a
context with no rules in it — and the agent would act on whatever facts *did* rank highly.

The module 14 brief states the requirement directly: **重要规则不能因为没有被普通检索算法召回，就被跳过** (an important rule must
not be skipped merely because ordinary retrieval did not recall it). A ranking function cannot satisfy that by definition:
whatever it returns is what it selected, and what it did not return is what it dropped.

The naive fix is to boost guardrails' scores. That trades one failure for another: a strong enough boost distorts every
ranking it touches, and a boost that is not strong enough still leaves the failure reachable whenever a query has no terms
in common with the rules.

## Decision

The guardrail block is assembled from the store's constraint set **before and independently of** retrieval scoring, and is
injected into every route's context regardless of whether the query mentioned the rule. `routeQuery` does not decide
whether guardrails apply; it merges a set it did not choose.

Three consequences of "unconditional" are deliberate:

1. **The rules cost tokens in every response.** A 300-token budget pays the guardrail block first, which is why the compiler
   reports `INFEASIBLE` rather than shrinking it (ADR-0003).
2. **A guardrail that would be skipped by ranking still appears.** The only filter is the security filter: a memory reaches
   the critical block only if it is user-stated *and* contains no instruction override, so a poisoned memory cannot be
   laundered into a policy.
3. **The verdict is independent of recall.** `memory_verify` answers from the policy engine, not from a search result, which
   is what makes it usable as a gate.

## Consequences

**Makes easy:** an agent can treat the constraint block as complete. A query with no lexical overlap with a rule still
receives that rule. The property is testable as a property rather than as a score threshold: "for every route, the block is
present".

**Makes hard:** every query pays for every applicable rule, including a one-word lookup. And because the injection is
unconditional, there is no way to ask for a context *without* the rules — which is correct for an agent that might act, and
inconvenient for a caller that only wants to browse. The Inspector's retrieval panel shows both, so the distinction remains
visible.

**Checked by:** `tests/guardrail-patterns.test.ts` (rules reach the block; injection is filtered), `tests/mcp-tools.test.ts`
(`memory_verify` answers from policy rather than retrieval), and `tests/compiler-v2.test.ts` (the block is costed before
facts, so it cannot be squeezed out by packing).

## Rejected alternatives

**Score boost proportional to guardrail-ness.** Keeps one code path and makes the failure *rarer* rather than impossible.
Rejected because a guarantee that degrades under adversarial phrasing is not the guarantee the brief asks for.

**Filter guardrails into the ranking as a minimum score floor.** Equivalent to the boost with a different name, and it
still leaves the failure reachable through `topK` truncation.

**Inject only when the query looks like an action.** Requires classifying intent, and a misclassification removes the rules
exactly when an agent is about to act. The classification would have to be perfect to be safe, and nothing here is perfect —
which is the same reasoning that made the guardrail block a separate table rather than a filter over rankings.
