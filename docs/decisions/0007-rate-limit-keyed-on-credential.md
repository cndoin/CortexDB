# ADR-0007: Rate limiting keyed on the credential, not the address

**Status:** accepted

## Context

Module 16 asks for rate limiting and module 14 for resource-exhaustion defence. The standard shape for an HTTP service is a
limit per client IP address, and that shape is wrong here for a specific reason: **this server normally runs on loopback**,
where every agent on the machine connects from `127.0.0.1`. An address-keyed limit would therefore put a runaway agent and
every well-behaved one into the same bucket, so one agent's burst would refuse another agent's first request — in a product
whose stated advantage is cross-agent sharing.

The second design question is the algorithm. A fixed window lets a client spend its whole allowance in the last millisecond
of one window and again in the first millisecond of the next, so the effective peak is double the configured rate.

## Decision

A **token bucket**, keyed on the **bearer token** — the only per-client identity this surface has. With no token configured
there is no identity to key on, so the limit applies to the whole surface, which is the honest reading: an unauthenticated
loopback server cannot tell its callers apart.

The check runs **after authentication and before routing**, and that ordering has two consequences that contradict each
other on purpose:

- After auth, because the key is the credential and there is no credential to key on until it has been checked. A request
  with a wrong token therefore gets `401` even when the allowance is spent — an auth failure is not something the limiter can
  attribute to a client.
- Before routing, because the cost defended against is the work of answering and a `404` also costs, so a tokened client's
  misses consume the allowance and enumeration is bounded.

Four properties are enforced rather than assumed: a refused request does not consume (otherwise a client retrying at the
advertised interval is starved forever); the bucket does not bank while idle (otherwise a long-idle client spends many
windows at once); idle buckets are pruned (otherwise the map is one entry per token ever seen, and the limiter becomes the
exhaustion vector); and `/health` is never throttled (otherwise a busy server is marked dead and restarted under load).

## Consequences

**Makes easy:** one agent cannot starve another, and a client can see `X-RateLimit-Remaining` on the way through rather than
only learning about the limit when it is refused.

**Makes hard:** with a single configured token, all clients share one bucket — the per-credential design only helps once
tokens differ. That is a limitation of the auth model, not of the limiter, and it is the reason the token is sharded into a
digest rather than stored: the key must not be the secret itself.

**Checked by:** `tests/rate-limit.test.ts` (bucket arithmetic with an injected clock, so no test sleeps),
`tests/rate-limit-wire.test.ts` (429 with `Retry-After`, the auth-before-limiter ordering, that a 404 consumes the
allowance, and that `/health` stays reachable when the allowance is spent), and `sdk/python/test_rate_limit.py` (the client
sees a `RateLimited` with a usable interval, verified against a real `cortexdb serve`).

## Rejected alternatives

**A per-IP limit.** The conventional choice, and it collapses every agent on a loopback machine into one bucket. Rejected for
the reason above.

**A fixed window.** Simpler to reason about, and it permits a double-rate burst at a window boundary.

**A library (`express-rate-limit` and similar).** A bucket is arithmetic. The library would bring a framework and its
transitive tree into a project whose premise is that it installs and runs locally with nothing extra — the same judgement
module 08 records about vector databases.

**A cross-process limiter.** The unit of protection is one server process, and a second process means a second store. Shared
state would mean a dependency for a guarantee nobody asked for.
