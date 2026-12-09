/**
 * Request rate limiting for the REST surface (module 16, and module 14's resource-exhaustion defence).
 *
 * WHY THIS AND NOT A LIBRARY. A token bucket is a dozen lines; `express-rate-limit` would bring a framework and its
 * transitive tree into a project whose entire premise is that it runs locally with no heavy dependencies. The module
 * 08 note already made that call about vector databases, and the same reasoning applies here.
 *
 * THE DESIGN CHOICE THAT MATTERS IS WHAT THE KEY IS. Limiting by IP address is what a public API does, and it is wrong
 * here: this server is normally reached over loopback, where every client -- every agent on the machine -- is
 * 127.0.0.1, so a per-IP limit would let one runaway agent starve all the others. The bucket is therefore keyed on the
 * BEARER TOKEN when one is configured, which is the only per-client identity this surface has. Without a token there is
 * no identity to key on, so the limit applies to the whole surface -- which is honest: an unauthenticated loopback
 * server cannot tell its callers apart, and pretending otherwise would be a limit that does not limit.
 *
 * WHY A TOKEN BUCKET RATHER THAN A FIXED WINDOW. A fixed window lets a client spend its whole allowance in the last
 * millisecond of one window and again in the first of the next, so the effective peak is double the configured rate.
 * A bucket refills continuously, so the configured rate is the actual rate.
 *
 * MEASURED HONESTY NOTE: the clock is injected. A limiter tested with `Date.now()` can only be tested by sleeping, and a
 * sleeping test is one that gets deleted when it becomes flaky. Every test here drives time explicitly.
 */

export interface RateLimitOptions {
  /**
   * Requests allowed per refill window. Zero or absent disables the limit entirely, which is the default: a local
   * single-agent setup should not be throttled by default, and a limit nobody configured is a surprise.
   */
  requestsPerWindow?: number;
  /** Window length in milliseconds. Defaults to 60 000 -- the unit a "requests per minute" figure means. */
  windowMs?: number;
  /** Burst ceiling. Defaults to the window allowance, so a client may spend a full window's budget at once. */
  burst?: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  /** Tokens left after this request. A caller near the limit should see it before it is refused. */
  remaining: number;
  /** Milliseconds until at least one token is available. Zero when the request is allowed. */
  retryAfterMs: number;
  /** The ceiling this key is held to, so a 429 can say what was exceeded rather than only that something was. */
  limit: number;
}

/** One bucket per key. */
interface Bucket {
  tokens: number;
  /** When the bucket was last refilled, in the injected clock's units. */
  updatedAt: number;
}

/**
 * A token-bucket limiter with an injected clock.
 *
 * NOT SHARED ACROSS PROCESSES, deliberately: the unit of protection is one server process, and a second process means a
 * second store anyway. A cross-process limiter would need shared state, which would mean a dependency this project is
 * avoiding for a guarantee nobody asked for.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly capacity: number;
  private readonly windowMs: number;
  private readonly perTokenMs: number;

  constructor(options: RateLimitOptions = {}) {
    const perWindow = Math.trunc(options.requestsPerWindow ?? 0);
    this.capacity = perWindow > 0 ? Math.max(1, Math.trunc(options.burst ?? perWindow)) : 0;
    this.windowMs = Math.max(1, Math.trunc(options.windowMs ?? 60_000));
    // Milliseconds of wall clock that buy one token. Derived once so the hot path is a multiplication.
    this.perTokenMs = this.windowMs / Math.max(1, perWindow);
  }

  /** True when this instance will refuse anything. Lets a caller skip the bookkeeping entirely. */
  get enabled(): boolean {
    return this.capacity > 0;
  }

  /**
   * Spend one token for `key`, or report when one will be available.
   *
   * A REFUSED REQUEST DOES NOT CONSUME. Charging a client for a rejection would mean a client that retries at the
   * advertised interval is starved forever, which turns a rate limit into a lockout.
   */
  take(key: string, now: number): RateLimitDecision {
    if (!this.enabled) {
      return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterMs: 0, limit: 0 };
    }

    const bucket = this.buckets.get(key) ?? { tokens: this.capacity, updatedAt: now };

    // Refill for elapsed time. Clamped at capacity, so an idle client cannot bank more than one burst.
    if (now > bucket.updatedAt) {
      const gained = (now - bucket.updatedAt) / this.perTokenMs;
      bucket.tokens = Math.min(this.capacity, bucket.tokens + gained);
      bucket.updatedAt = now;
    }

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      this.buckets.set(key, bucket);
      return { allowed: true, remaining: Math.floor(bucket.tokens), retryAfterMs: 0, limit: this.capacity };
    }

    // Store the refilled state even on refusal, so the next call does not re-earn the same elapsed time.
    this.buckets.set(key, bucket);
    const needed = 1 - bucket.tokens;
    return {
      allowed: false,
      remaining: 0,
      retryAfterMs: Math.max(1, Math.ceil(needed * this.perTokenMs)),
      limit: this.capacity,
    };
  }

  /**
   * Drop buckets that have refilled completely, since they carry no information.
   *
   * WITHOUT THIS THE MAP IS A MEMORY LEAK KEYED ON CLIENT IDENTITY: one bucket per token ever seen, kept forever. An
   * attacker holding many tokens could grow it without bound, which would make the limiter itself the exhaustion
   * vector it was added to prevent.
   */
  prune(now: number): number {
    if (!this.enabled) return 0;
    let dropped = 0;
    for (const [key, bucket] of this.buckets) {
      // MEASURED DEFECT this fixes: the first version read `(now - bucket.updatedAt)`, but `take` sets `updatedAt` to
      // the time of the request, so a bucket that had just been spent looked fully refilled and was pruned away --
      // deleting the state that enforces the limit. The question is not how much time has passed since the last update;
      // it is whether the bucket WOULD be at capacity, which needs the time until it would get there:
      //
      //     tokens + elapsed/perToken >= capacity
      //
      // solved for the elapsed time that empties it: `capacity - tokens` tokens short, one per `perTokenMs`.
      const refillsIn = (this.capacity - bucket.tokens) * this.perTokenMs;
      if (bucket.updatedAt + refillsIn <= now) {
        this.buckets.delete(key);
        dropped++;
      }
    }
    return dropped;
  }

  /** Buckets currently tracked. Exposed so the leak test can assert the map does not grow without bound. */
  get size(): number {
    return this.buckets.size;
  }
}

/** Parse limiter settings from the environment, matching the rest of the transport configuration. */
export function rateLimitFromEnv(env: Record<string, string | undefined> = process.env): RateLimitOptions {
  const perWindow = env.CORTEXDB_HTTP_RATE_LIMIT;
  if (perWindow === undefined) return {};

  // AN EMPTY VALUE IS A CONFIGURATION ERROR, NOT "DISABLED". MEASURED DEFECT this fixes: the first version returned {}
  // for an empty string, which reads as "no limit configured" -- so a typo would silently remove the protection while
  // looking like a successful configuration. Zero stays expressible because an operator may want to switch the limit
  // off in a file without deleting the line.
  if (perWindow.trim() === "") {
    throw new Error(`CORTEXDB_HTTP_RATE_LIMIT must be a non-negative integer, got ${JSON.stringify(perWindow)}`);
  }

  const parsed = Number(perWindow);
  // MEASURED lesson from `CORTEXDB_HTTP_PORT`: `Number("")` is 0 and 0 is a meaningful value for a port, so an empty
  // string had to be rejected explicitly. Here zero is also meaningful ("disabled"), so the same guard is needed --
  // a typo must not silently configure "no limit at all", which is the failure that looks like success.
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`CORTEXDB_HTTP_RATE_LIMIT must be a non-negative integer, got ${JSON.stringify(perWindow)}`);
  }

  const options: RateLimitOptions = { requestsPerWindow: parsed };
  const window = env.CORTEXDB_HTTP_RATE_WINDOW_MS;
  if (window !== undefined && window.trim() !== "") {
    const windowMs = Number(window);
    if (!Number.isInteger(windowMs) || windowMs <= 0) {
      throw new Error(`CORTEXDB_HTTP_RATE_WINDOW_MS must be a positive integer, got ${JSON.stringify(window)}`);
    }
    options.windowMs = windowMs;
  }
  return options;
}
