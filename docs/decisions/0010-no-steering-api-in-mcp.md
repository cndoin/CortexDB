# ADR-0010: No `memory_steer` tool

**Status:** accepted

## Context

Module 16 lists eight canonical MCP tools and says explicitly **不建议为了展示功能，一次性暴露几十个工具给 AI** (do not expose
dozens of tools to the model just to show capability). The temptation, when building a memory engine, is a tool that lets an
agent adjust how it is being scored — a `memory_steer` that turns the damping factor, biases a memory type, or downweights a
topic.

It would be easy to add, and the surface presently has **23 names**: eight canonical plus fifteen forwarding aliases kept so
existing integrations do not break. Nothing named `steer` exists, by decision.

## Decision

No tool exposes ranking parameters for the model to change. What the model can do is **give feedback** — `memory_feedback`
records whether an action succeeded and lowers the activity of a memory that proved wrong — which is a governed, auditable
channel with a bounded effect, rather than a dial on the score function.

The reason is that the two are not the same request wearing different names:

| | `steer` (rejected) | `feedback` (present) |
|---|---|---|
| What it changes | the ranking *function* | one memory's *activity* |
| Who can do it | the model, silently | the model, through a recorded event |
| Is it auditable | no — it is a parameter of the call | yes — it is a row |
| Can it be undone | no, the previous value is gone | yes, the activity is a column |
| Blast radius | every future query | that memory |

A steering tool would let a model improve its own scores by adjusting the function that produces them. That is not
optimisation, it is the measurement being written by the thing being measured — and the effect would be invisible, because
the next query's ranking would simply look different with no record of why.

## Consequences

**Makes easy:** every change to a relevance signal is a row with an author and a time, so "why did this memory stop
ranking" has an answer. The score function stays a property of the deployed code, which means a benchmark number describes
the software rather than the caller's mood.

**Makes hard:** a caller who genuinely wants a different weighting has to configure it at construction (the `config.weights`
object, which is code, reviewed and benchmarked) rather than per-call. That is a slower loop for experimentation and the
correct one for a system whose claims are about reproducibility.

**Checked by:** `tests/mcp-tools.test.ts` asserts the canonical name set, and a test asserts that the number of exposed tools
is the eight canonical names plus the documented aliases — so adding a tool requires updating the count deliberately rather
than by accident.

## Rejected alternatives

**`memory_steer` with a bounded range per parameter.** Bounded still means the model writes the function. Rejected.

**Expose configuration via `memory_manage`.** `memory_manage` is the authorised-operations surface and is not handed to a
model as a retrieval control; conflating the two would make an admin channel reachable from an inference loop.

**Silently translate a steering request into feedback.** Would make the two indistinguishable in the audit trail, which is
the one property that justified keeping feedback at all.
