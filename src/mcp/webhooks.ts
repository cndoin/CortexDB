/**
 * Webhook event notification (module 16).
 *
 * WHY THIS IS NOT ATTACHED TO THE WRITE PATH. A webhook is an outbound HTTP request to a URL the operator configured. HTTP
 * fails: DNS breaks, the receiver returns 500, TLS expires, and the receiver may simply be slower than the write that
 * triggered it. If a delivery were awaited inside a write, a memory system's availability would become a function of some
 * other service's uptime -- and this project's whole claim is that it works offline, with no dependency that can be down.
 *
 * So a delivery is FIRE-AND-FORGET off a bounded queue, and the loss of a delivery never loses or blocks a write. What that
 * costs is stated rather than hidden: a delivery can be dropped when the queue is full, and there is no retry. Both are
 * counted and readable through `stats()`, because a notification mechanism that silently stops notifying is worse than none --
 * an operator's alert threshold would never fire.
 *
 * WHY SUBSCRIPTION IS EXPLICIT ABOUT CONTENT. A webhook payload leaves the machine. The plan is emphatic that local-first
 * means "禁止默认上传用户数据", so the payload here carries METADATA about a commit -- id, hash, op count, a redacted message
 * -- and never the stored fact text. An operator who wants the content opts in per-subscription with `includeContent`, and the
 * README says plainly that doing so sends memory contents to that URL. A default that leaked content would make every
 * webhook a data-export channel nobody chose.
 */
import { createHash, createHmac } from "node:crypto";

/** What a commit-level event reports. Deliberately no fact text unless the subscription opts in. */
export interface WebhookEvent {
  /** Stable name a subscription can filter on. */
  type: "commit.created" | "commit.rolled-back";
  /** When the engine emitted it, ISO 8601. */
  at: string;
  commit: {
    id: number;
    hash: string;
    message: string;
    op_count: number;
  };
  /**
   * The store's file namespace, so one receiver can serve several stores and tell them apart. It is the value of
   * `CORTEXDB_NAMESPACE` when set, otherwise `"default"` -- never an absolute path, which would leak the operator's
   * directory layout to the receiver.
   */
  namespace: string;
}

export interface WebhookSubscription {
  /** A stable id, so a delivery log can say which subscription failed. */
  id: string;
  /** Where to POST. Validated at construction, not at delivery time. */
  url: string;
  /** Which event types to deliver. Empty means all of them. */
  events?: WebhookEvent["type"][];
  /**
   * The shared secret for the `X-CortexDB-Signature` header, as HMAC-SHA256 over the exact bytes sent.
   *
   * Optional, and its absence is worth being explicit about: without it a receiver cannot distinguish a delivery from this
   * engine from one an attacker who guessed the URL crafted. The README says to set it. It is not required here because a
   * loopback receiver in a test has nothing to verify against.
   */
  secret?: string;
  /** Opt in to including fact text. Off by default; see the header comment. */
  includeContent?: boolean;
}

export interface WebhookStats {
  /** Deliveries attempted. */
  attempts: number;
  /** Deliveries the receiver accepted (any 2xx). */
  delivered: number;
  /** Non-2xx responses. Not retried. */
  rejected: number;
  /** Requests that never completed: connection refused, DNS, timeout. */
  failed: number;
  /** Events dropped because the queue was full when they were emitted. */
  dropped: number;
  /** Events accepted into the queue and not yet resolved. */
  queued: number;
  /** Every subscription still registered. */
  subscriptions: number;
}

export interface WebhookOptions {
  /** Queue depth. When full, new events are DROPPED and counted, never buffered unboundedly. Default 256. */
  queueLimit?: number;
  /** Per-delivery deadline. Default 5000 ms. */
  timeoutMs?: number;
  /** Injected in tests so a delivery can be awaited deterministically. */
  fetchImpl?: typeof fetch;
}

/**
 * Validate a subscription URL at construction.
 *
 * Only http and https. A `file:` or `data:` URL would turn a webhook registration into a local file read or an arbitrary
 * data exfiltration primitive, and neither is what the operator asked for. This is the same reasoning that keeps a request
 * from supplying the database path.
 */
function validateUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`webhook url is not a valid URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`webhook url must use http or https, not ${parsed.protocol}`);
  }
  return parsed.toString();
}

/** The signature header value: `sha256=<hex>` over the exact body bytes. */
export function signPayload(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

export class WebhookDispatcher {
  private readonly subscriptions = new Map<string, WebhookSubscription>();
  private readonly queue: { event: WebhookEvent; content?: string }[] = [];
  private readonly counts = { attempts: 0, delivered: 0, rejected: 0, failed: 0, dropped: 0 };
  private inFlight = 0;
  private readonly queueLimit: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: WebhookOptions = {}) {
    this.queueLimit = options.queueLimit ?? 256;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    // `fetch` is resolved lazily from the global scope so a Node without it fails at delivery, not at construction -- a
    // store that never registers a webhook must not need one.
    this.fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  }

  /** Register or replace a subscription. Replacing by id is deliberate: a config reload should not accumulate duplicates. */
  subscribe(subscription: WebhookSubscription): WebhookSubscription {
    if (subscription.id.trim().length === 0) throw new Error("webhook subscription requires an id");
    const stored: WebhookSubscription = { ...subscription, url: validateUrl(subscription.url) };
    this.subscriptions.set(stored.id, stored);
    return stored;
  }

  unsubscribe(id: string): boolean {
    return this.subscriptions.delete(id);
  }

  list(): WebhookSubscription[] {
    return [...this.subscriptions.values()].map((subscription) => ({
      ...subscription,
      // The secret is never returned, the same way the HTTP token is never echoed: a listing endpoint that returns it turns
      // `memory_manage` into a credential read for anyone who can call it.
      ...(subscription.secret === undefined ? {} : { secret: "***" }),
    }));
  }

  stats(): WebhookStats {
    return {
      ...this.counts,
      queued: this.queue.length + this.inFlight,
      subscriptions: this.subscriptions.size,
    };
  }

  /**
   * Emit an event. Returns immediately; delivery happens off the queue.
   *
   * The `content` argument is only used for subscriptions that opted in, and is resolved per subscription at delivery time so
   * a subscriber without the flag never has the text in memory on its behalf.
   */
  emit(event: WebhookEvent, content?: string): void {
    if (this.subscriptions.size === 0) return;

    if (this.queue.length >= this.queueLimit) {
      // DROPPED, not buffered. An unbounded queue on a write path is a memory leak with a friendly name: a receiver that stops
      // reading would grow the engine until the process died, which is a worse failure than a missed notification.
      this.counts.dropped += 1;
      return;
    }

    this.queue.push({ event, content });
    // Not awaited. The microtask still runs before the caller's next await point, so a test can settle it.
    void this.drain();
  }

  /** Wait for the queue and every in-flight delivery to settle. For tests and orderly shutdown. */
  async idle(): Promise<void> {
    while (this.queue.length > 0 || this.inFlight > 0) {
      await this.drain();
    }
  }

  private draining: Promise<void> | undefined;

  private drain(): Promise<void> {
    this.draining ??= (async () => {
      try {
        while (this.queue.length > 0) {
          const item = this.queue.shift()!;
          this.inFlight += 1;
          try {
            await this.deliver(item.event, item.content);
          } finally {
            this.inFlight -= 1;
          }
        }
      } finally {
        this.draining = undefined;
      }
    })();
    return this.draining;
  }

  private async deliver(event: WebhookEvent, content: string | undefined): Promise<void> {
    for (const subscription of this.subscriptions.values()) {
      if (subscription.events !== undefined && subscription.events.length > 0) {
        if (!subscription.events.includes(event.type)) continue;
      }

      const body = JSON.stringify({
        ...event,
        ...(subscription.includeContent && content !== undefined ? { content } : {}),
      });

      const headers: Record<string, string> = {
        "content-type": "application/json; charset=utf-8",
        // Lets a receiver deduplicate a delivery it saw twice, and lets it tell this engine's deliveries apart from a
        // stranger's POST to the same URL.
        "x-cortexdb-event": event.type,
        "x-cortexdb-delivery": createHash("sha256")
          .update(JSON.stringify([event.namespace, event.type, event.commit.id, subscription.id]))
          .digest("hex").slice(0, 32),
      };
      if (subscription.secret !== undefined) headers["x-cortexdb-signature"] = signPayload(subscription.secret, body);

      this.counts.attempts += 1;
      try {
        const response = await this.fetchImpl(subscription.url, {
          method: "POST",
          redirect: "manual",
          headers,
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (response.ok) this.counts.delivered += 1;
        else this.counts.rejected += 1;
        await response.body?.cancel().catch(() => undefined);
      } catch {
        // A failed delivery is counted and dropped. No retry: a retry queue is a second store with its own durability
        // problem, and the plan's scope for this feature is notification, not message delivery.
        this.counts.failed += 1;
      }
    }
  }
}

/**
 * Build the event for a commit, from the fields the ledger already has.
 *
 * Kept separate from `emit` so the shape is testable without a dispatcher, and so the decision about what is included is
 * visible in one place.
 */
export function commitEvent(
  commit: { id: number; hash: string; message: string; op_count: number },
  options: { at: string; namespace: string; type?: WebhookEvent["type"] },
): WebhookEvent {
  return {
    type: options.type ?? "commit.created",
    at: options.at,
    commit: {
      id: commit.id,
      hash: commit.hash,
      message: commit.message,
      op_count: commit.op_count,
    },
    namespace: options.namespace,
  };
}
