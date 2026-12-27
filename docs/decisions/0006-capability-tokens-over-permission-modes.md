# ADR-0006: Capability tokens over permission modes

**Status:** accepted design; current implementation issues correlation metadata only.

The current CortexDB release does not consume a confirmation token or expose an approval/execute endpoint.
The deterministic token, digest and expiry correlate a proposed action for an external operator workflow,
not a bearer capability, signed authorization, or proof of approval. The installed guard hook denies
`REQUIRE_CONFIRMATION`; a caller must not treat possession of the token as permission to run anything.

## Context

A policy engine has to answer "may this action proceed?" and there are two familiar shapes:

**Modes.** A session is in `ask`, `auto-approve` or `deny-all`. Cheap, and it cannot express the case that matters most:
*this specific action* is dangerous, and everything else in the same session is not.

**Per-call confirmation.** The engine returns `REQUIRE_CONFIRMATION` with a token, and the caller re-submits with it. More
machinery, and it can express exactly which action was confirmed.

The failure that decides between them is **replay**. If the token is not bound to the action, then a token obtained for
"reorder the imports in main.ts" can be presented for "delete the production database", and the confirmation the user gave
becomes authorisation for something they never saw. That is not a subtle bug: it is the confirmation mechanism being
usable as a bypass.

## Decision

Four verdicts, not three:

```ts
type PolicyVerdict = "ALLOW" | "DENY" | "REQUIRE_CONFIRMATION" | "UNDECIDED";
```

`REQUIRE_CONFIRMATION` carries correlation metadata **bound to a digest of the exact action**. A future capability
implementation must validate the exact action and scope against authenticated, independent operator approval and consume
the authorization once. The current correlation metadata does not perform that authorization. A `block` rule produces `DENY`, a `confirm` rule
produces `REQUIRE_CONFIRMATION`, and the two are never collapsed into one severity — "never do this" and "this needs eyes
on it" are different instructions.

`UNDECIDED` exists because three verdicts would force an unknown action into either allow or deny. It reads as **NOT
approved**: it is not a pass, and a caller that treats it as one has inverted the intent.

## Consequences

**Makes easy:** a caller can tell the three refusal-ish outcomes apart — blocked outright, needing a human, and not
recognised. Each calls for a different response, and a two-way branch silently merges two of them.

**Makes hard:** the caller must handle four outcomes and arrange independent operator review for the confirmation path. And because
`UNDECIDED` is not a pass, a host integrating this has to decide what to do with an unrecognised action — which is work the
verdict deliberately does not do for them.

**Checked by:** `tests/policy.test.ts` (the four verdicts and the deterministic digest binding, not authenticated approval or execution), `tests/guardrail-patterns.test.ts`
(the block/confirm distinction), and the README's worked example, which uses a **benign** action on purpose: demonstrating
unknown-action behaviour with "delete the production database" returns `DENY` from a builtin rule rather than `UNDECIDED`,
which hides the distinction the example exists to show.

## Rejected alternatives

**A session mode (`ask` / `auto` / `deny`).** Simple, and it cannot distinguish the one dangerous action from the twenty
safe ones around it. It also gives the caller no way to show *which* action was approved.

**An unbound confirmation token.** The first implementation. Rejected because a token that authorises any action is not a
confirmation — it is a reusable master key, and the user's approval of one thing becomes approval of everything.

**Three verdicts, mapping unknown actions to `DENY`.** Safe in the narrow sense and wrong in practice: it makes an
unrecognised action indistinguishable from a forbidden one, so a caller cannot tell "the rules say no" from "no rule
matched", and an operator cannot tell which rules to add.

## A note on what this decision does not do

`memory_verify` returning `DENY` is advice. It is not an enforcement boundary: an agent that ignores the verdict executes
whatever it was going to execute. The real interception has to happen in the agent or its host. This is stated in the
module 14 brief and it is repeated here because a policy engine that reads as a sandbox is more dangerous than one that
reads as advice.
