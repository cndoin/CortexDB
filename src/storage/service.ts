/**
 * The memory service: the single entry point that the MCP server and the Web Inspector
 * both call.
 *
 * Keeping one service means the two interfaces cannot drift. A rollback triggered from the
 * dashboard and a rollback triggered over MCP run the same code, so there is one place for
 * the behaviour to be wrong.
 */

import { TieredVectors, hotVectorLimit } from "./tiered-vectors.js";
import { createHash, randomUUID } from "node:crypto";
import { screenForStorage, type SensitivityFinding } from "../engine/redact.js";
import { Store } from "../storage/store.js";
import {
  embeddingKey,
  isFiniteEmbeddingVector,
  packVector,
  unpackVector,
  type Embedder,
} from "../engine/embedder.js";
import {
  indexCorpus,
  reinforce,
  retrieve,
  activityWeight,
  type IndexedCorpus,
} from "../engine/tc-synppr.js";
import { encryptText } from "./encryption.js";
import {
  compile,
  type CompiledContext,
  type CompilerOptions,
} from "../engine/compiler.js";
import {
  compileForResponse as compileResponseBudget,
  type BudgetedContext,
  type CompilerV2Options,
} from "../engine/compiler-v2.js";
import {
  DEFAULT_CONFIG,
  EDGE_PHI,
  type EdgeKind,
  type MemoryEdge,
  type MemoryNode,
  type RetrievalTrace,
  type ScoredNode,
  type SourceAuthority,
  type SynPPRConfig,
} from "../engine/types.js";
import {
  buildTimeline,
  canonicalInstant,
  detectConflicts,
  intervalOf,
  isAnswerableAt,
  isCurrentlyTrue,
  supersededValidTo,
  toMillis,
  validateValidity,
  type TimelineEntry,
  type ConflictPair,
} from "../engine/temporal.js";
import { nodeFromRow } from "../engine/node.js";
import { canSupersede, classifyMemory, type MemoryType } from "../engine/memory-types.js";
import { evaluateRetention, type RetentionPolicy } from "./retention.js";
import { EXPORT_FORMAT, EXPORT_VERSION, buildExport, parseExport, type ExportedNode, type ExportedEdge } from "./portability.js";
import { readErasedIds } from "./erase.js";
import { InvalidWriteRequestId, StrictReplacementConflict, WriteRequestKeyConflict } from "./operation-errors.js";
import { TemporalRedirectIndex } from "../engine/redirect-index.js";
import {
  configForPlan,
  liveGuardrails,
  requiresGuardrails,
  route,
  type RoutePlan,
  type RouterOptions,
} from "../engine/router.js";
import { executeRetrievalPlan, toScoredNodes, type PathExecution } from "../engine/retrieval-mixed.js";
import { retrieveAtValidityTime } from "../engine/historical-retrieval.js";
import { inspectStoredReplacementEvidence, type ReplacementEvidenceOptions } from "../engine/replacement-evidence.js";
import { tokenize } from "../engine/text.js";
import type { DenseIndexMode } from "../engine/dense-index.js";
import { applyRouteFeedback } from "./route-feedback.js";
import { GraphSnapshot } from "./graph-snapshot.js";
import { buildPackedAdjacency } from "../engine/graph-adjacency.js";

import { BUILTIN_GUARDRAILS } from "../engine/guardrails.js";
import { evaluatePolicy, rulesFromMemories, type PolicyRequest } from "../engine/policy.js";

export function lowMemoryFromEnv(env: Record<string, string | undefined>): boolean {
  const mode = env.CORTEXDB_MEMORY_MODE;
  if (mode === undefined || mode === "normal") return false;
  if (mode === "low") return true;
  throw new Error("CORTEXDB_MEMORY_MODE must be normal or low");
}

export interface ServiceOptions {
  dbPath: string;
  nonBlockingOpen?: boolean;
  readonly?: boolean;
  hotVectors?: number;
  embeddingStorage?: "float32" | "int8";
  fileKey?: Buffer | null;
  persistGraph?: boolean;
  lowMemory?: boolean;
  config?: Partial<SynPPRConfig>;
    /**
     * Maintain the FTS5 index. Default `true`.
     *
     * Passed straight to `Store`. Set it to `false` to keep ONE copy of the fact text on disk instead of
     * three -- `memory_nodes.content`, `memory_fts.content` and the FTS5 shadow table -- because
     * `query()` ranks from `indexed` and never consults FTS. The only consumer of `ftsSearch` in this
     * tree is the BM25 benchmark baseline, which is not part of the product path.
     *
     * This does NOT encrypt anything. It removes two of the three copies that make the encryption story
     * impossible to tell; see docs/decisions/encryption-not-wired.md.
     */
    fullTextIndex?: boolean;

    /**
     * Keep `content` out of the commit ledger. Default `false`.
     *
     * The ledger stores a full row image per write, and that image measured IDENTICAL, key for key, to a `memory_nodes` row --
     * `content` included. It is the last of the plaintext copies listed in docs/decisions/encryption-not-wired.md.
     *
     * With this on, those images keep every field rollback and idempotent replay need and drop only the text, which the live
     * row still holds. Two consequences, both checked rather than hoped for: a privacy-erased write can no longer be replayed
     * (its fact may be gone, so it raises instead of returning a redacted body), and a fact that has since been rewritten also
     * refuses replay rather than returning the old text.
     *
     * Default stays `false` because a ledger that reconstructs history without the live table is genuinely useful, and because
     * changing it silently would alter what an existing rollback restores.
     */
    redactLedgerContent?: boolean;
    /**
     * Encrypt a fact's text at rest. Default: no encryption.
     *
     * Pass a 32-byte key, or set `CORTEXDB_ENCRYPTION_KEY` (64 hex characters) or `CORTEXDB_KEY_FILE` and let
     * `loadOrCreateKey` supply one. Passed straight to `Store`.
     *
     * WHAT THIS COVERS, and it depends on the other two options: the ONLY plaintext copy is `memory_nodes.content` once
     * `fullTextIndex:false` and `redactLedgerContent:true` are also set. `encryptionCoverage()` reports whether that holds
     * for a given database, so a caller cannot believe it is encrypted when two copies are still readable.
     */
    encryptionKey?: Buffer;
}

export interface UpsertInput {
  /** Stable key for retrying this write on the same database. */
  request_id?: string;
  id?: string;
  content: string;
  source?: SourceAuthority;
  is_guardrail?: boolean;
  session_id?: string;
  topic?: string;
  /** When this fact becomes true. Defaults to now. */
  valid_from?: string;
  /** When this fact stops being true, if it is already known. Defaults to open. */
  valid_to?: string | null;
  /**
   * When the database recorded this version. Defaults to now.
   *
   * Supplied for imports and for reproducing a historical write. It is NOT the valid time:
   * a backdated correction takes `valid_from` in the past and leaves this at now, which is
   * the whole point of carrying two clocks.
   */
  recorded_at?: string;
  /**
   * The memory type (module 09).
   *
   * OPTIONAL AND TYPED, rather than reachable only through a cast. The field was read via `(input as {...})` for
   * two rounds, which meant a TypeScript caller could not pass it without lying to the compiler -- and a caller who
   * does not pass it gets `classifyMemory`, which is the right default but not a substitute for being able to state
   * the type when you know it.
   */
  memory_type?: MemoryType;
  /** Internal confidence assigned by the evidence gate to an inferred memory. */
  inferredAlpha?: number;

  /** Ids this fact supersedes. Each gets a REPLACED_BY edge from the old node. */
  replaces?: string[];
  /** Opt-in atomic correction: every predecessor must be open and current, with no scheduled successor. */
  strict_replaces?: boolean;
  /** Causal links to existing nodes. */
  links?: { to: string; kind: EdgeKind }[];
}

export interface UpsertResult {
  /** Internal, non-enumerable marker: the durable receipt was replayed, not a new commit. */
  readonly replayed?: true;
  node: MemoryNode;
  superseded: string[];
  /** Additive replacement receipt. Absent for writes without replacements and old persisted receipts. */
  replacement_outcomes?: { id: string; status: "superseded" | "historical_link" | "not_found" }[];
  edges: number;
  commit: { id: number; hash: string };
}

interface NodeRow {
  id: string;
  content: string;
  valid_from: string;
  valid_to: string | null;
  recorded_at: string;
  invalidated_at: string | null;
  source_authority: string;
  alpha: number;
  validation_count: number;
  last_activated_at: string;
  is_guardrail: number;
  session_id: string;
  topic: string;
  created_commit: number;
  /** Null unless archived. Kept separate from `invalidated_at`; see Store.setArchived. */
  archived_at?: string | null;
}

function rowToNode(row: NodeRow): MemoryNode {
  // One mapping, shared with the benchmark and the diagnostics. A second copy is how the
  // `activation_count` drift happened; see src/engine/node.ts.
  return nodeFromRow(row as unknown as Record<string, unknown>);
}

function rowToEdge(row: Record<string, unknown>): MemoryEdge {
  return {
    id: Number(row.id),
    from_id: String(row.from_id),
    to_id: String(row.to_id),
    kind: String(row.kind) as EdgeKind,
    weight: Number(row.weight),
    coactivation_count: Number(row.coactivation_count),
  };
}

/** Parse a temporal query argument, rejecting anything that is not an instant. */
function canonicalMillis(value: string | number): number {
  return Date.parse(canonicalInstant(value));
}

interface CorpusRows {
  nodes: NodeRow[];
  edges: Record<string, unknown>[];
}

interface EmbeddedSnapshot {
  corpus: IndexedCorpus;
  computed: number;
  cached: number;
}

interface RouteExecutionOptions {
  hanBM25?: boolean;
  topK?: number;
  now?: number;
  asOf?: number;
  latencyBudgetMs?: number;
  router?: RouterOptions;
  topic?: string;
  sessionId?: string;
  vectorIndex?: DenseIndexMode;
  useFeedback?: boolean;
  signal?: AbortSignal;
}

export class MemoryService {
  /**
   * What the last write removed, so a caller can be told rather than silently given different text.
   *
   * A write that quietly rewrote the content would be exactly the surprise that teaches an agent to distrust the
   * store, so the findings are kept and surfaced instead of being discarded after redaction.
   */
  lastScreening: SensitivityFinding[] = [];

  /** Opt-in refusal. Off by default because losing a fact is worse than storing a redacted credential. */
  strictScreening = false;

  readonly store: Store;
  readonly config: SynPPRConfig;
  /** Version chain index. Rebuilt from the graph on demand; see module 04. */
  readonly redirects: TemporalRedirectIndex;
  private corpus: IndexedCorpus | undefined;
  private corpusDirty = false;
  private workerProfileId?: string;
  private readonly workerLifetime = new AbortController();
  get searchWorkerLifetime(): AbortSignal { return this.workerLifetime.signal; }
  private readonly graphSnapshot?: GraphSnapshot;
  private readonly hotVectors: number | undefined;
  private readonly lowMemory: boolean;
  private dataVersion: number | undefined;
  private fixedNow: number | undefined;

  /** See ServiceOptions.redactLedgerContent. */
  private redactLedgerContent: boolean = false;
  private readonly readCorpusRows: () => CorpusRows;
  private neural?: {
    embedder: Embedder;
    snapshots: WeakMap<IndexedCorpus, Promise<EmbeddedSnapshot>>;
  };

  constructor(options: ServiceOptions) {
    this.hotVectors = hotVectorLimit(options.hotVectors ?? process.env.CORTEXDB_HOT_VECTORS);
    this.lowMemory = options.lowMemory ?? lowMemoryFromEnv(process.env);
    this.store = new Store({
      path: options.dbPath, nonBlockingOpen: options.nonBlockingOpen, readonly: options.readonly, fullTextIndex: options.fullTextIndex,
      encryptionKey: options.encryptionKey, embeddingStorage: options.embeddingStorage, fileKey: options.fileKey,
    });
    if (options.persistGraph ?? process.env.CORTEXDB_GRAPH_CACHE === "1") {
      this.graphSnapshot = new GraphSnapshot(this.store.db);
    }
    this.config = { ...DEFAULT_CONFIG, now: Date.now(), ...options.config };
    this.fixedNow = options.config?.now;
    // Whether ledger row images drop `content`. See ServiceOptions.redactLedgerContent and `ledgerImage`.
    this.redactLedgerContent = options.redactLedgerContent === true;
    this.redirects = new TemporalRedirectIndex(this.store);
    this.readCorpusRows = this.store.db.transaction(() => {
      const paused=this.store.pausedSessions();
      // ARCHIVED FACTS ARE EXCLUDED FROM THE CORPUS, AND THIS IS WHERE ARCHIVING ACTUALLY TAKES EFFECT.
      //
      // The corpus is what `indexCorpus` builds the inverted index and the graph from, and what every ranking is served from. A
      // fact left in it is a candidate for every query no matter what the retention report recommended -- which is why the
      // `archive` action was, until now, a recommendation with no mechanism behind it. Filtering here rather than at scoring
      // time also means an archived fact costs nothing per query: it is not in the index at all.
      //
      // `allNodes` still returns them, so `getNode`, `history` and export keep working on an archived fact. Archiving hides a
      // fact from search; it does not make it disappear.
      return {
        nodes: this.store.corpusNodes(paused) as unknown as NodeRow[],
        edges: this.lowMemory||paused.size ? this.store.corpusEdges(paused) : this.store.allEdges(),
      };
    });
  }

  close(): void {
    this.workerLifetime.abort(new Error("Search service closed"));
    this.store.close();
  }

  /** True when asynchronous queries have an embedding backend. */
  get usesNeuralSeeds(): boolean {
    return this.neural !== undefined;
  }

  get activeEmbeddingModel(): string | undefined {
    return this.neural?.embedder.model;
  }

  private pendingEmbedder?: symbol;

  async useEmbedder(embedder: Embedder): Promise<{ computed: number; cached: number }> {
    if (this.lowMemory) throw new Error("Neural embeddings require CORTEXDB_MEMORY_MODE=normal.");
    if (!Number.isSafeInteger(embedder.dimensions) || embedder.dimensions <= 0) {
      throw new Error(`Invalid embedding dimensions from ${embedder.model}`);
    }
    const pending = Symbol();
    this.pendingEmbedder = pending;
    try {
      const corpus = this.indexed;
      // Empty stores otherwise appear to have loaded a backend without ever
      // validating its output. Existing cache-only nonempty loads still avoid
      // calling the backend until a real query needs it.
      if (corpus.nodes.size === 0) {
        const vectors = await embedder.embed(["cortexdb warmup probe"]);
        if (vectors.length !== 1 || !isFiniteEmbeddingVector(vectors[0], embedder.dimensions)) {
          throw new Error(`Invalid embedding warmup vector from ${embedder.model}`);
        }
      }
      const snapshot = this.embedSnapshot(corpus, embedder);
      const { computed, cached } = await snapshot;
      if (this.pendingEmbedder === pending) {
        this.neural = { embedder, snapshots: new WeakMap([[corpus, snapshot]]) };
      }
      return { computed, cached };
    } finally {
      if (this.pendingEmbedder === pending) this.pendingEmbedder = undefined;
    }
  }

  private async embedSnapshot(corpus: IndexedCorpus, embedder: Embedder): Promise<EmbeddedSnapshot> {
    const modelKey = `${embedder.model}:${embedder.dimensions}`;
    const unique = new Map<string, string>();
    const hashesByNode = new Map<string, string>();
    for (const node of corpus.nodes.values()) {
      const key = embeddingKey(modelKey, node.content);
      unique.set(key, node.content);
      hashesByNode.set(node.id, key);
    }

    const keys = [...unique.keys()];
    const tiered = this.hotVectors !== undefined;
    const cachedRows = this.store.loadEmbeddings(keys, tiered);

    const vectorsByHash = new Map<string, Float32Array>();
    for (const [hash, blob] of cachedRows) {
      if (tiered) {
        if (!TieredVectors.valid(blob, embedder.dimensions)) cachedRows.delete(hash);
      } else if (blob.length === embedder.dimensions * Float32Array.BYTES_PER_ELEMENT) {
        const vector = unpackVector(blob);
        if (isFiniteEmbeddingVector(vector, embedder.dimensions)) vectorsByHash.set(hash, vector);
      }
    }

    const missing = keys.filter((key) => !(tiered ? cachedRows : vectorsByHash).has(key));
    if (missing.length > 0) {
      const texts = missing.map((key) => unique.get(key)!);
      const vectors = await embedder.embed(texts);
      if (vectors.length !== texts.length || vectors.some((vector) => !isFiniteEmbeddingVector(vector, embedder.dimensions))) {
        throw new Error(`Invalid embedding dimensions or non-finite vector from ${embedder.model}`);
      }

      const toPersist: {
        key: string;
        model: string;
        dimensions: number;
        vector: Buffer;
      }[] = [];

      for (let i = 0; i < missing.length; i++) {
        const vector = vectors[i];
        if (!tiered) vectorsByHash.set(missing[i], vector);
        toPersist.push({
          key: missing[i],
          model: embedder.model,
          dimensions: vector.length,
          vector: packVector(vector),
        });
      }

      this.store.saveEmbeddings(toPersist);
      if (tiered) {
        for (const [key, blob] of this.store.loadEmbeddings(missing, true)) cachedRows.set(key, blob);
      } else if (this.store.quantizedEmbeddings) {
        for (const [key, blob] of this.store.loadEmbeddings(missing)) vectorsByHash.set(key, unpackVector(blob));
      }
    }

    const embeddings = this.hotVectors === undefined
      ? new Map<string, Float32Array>()
      : new TieredVectors(hashesByNode, cachedRows, embedder.dimensions, this.hotVectors);
    if (embeddings instanceof Map) {
      for (const [id, hash] of hashesByNode) embeddings.set(id, vectorsByHash.get(hash)!);
    }
    return {
      corpus: { ...corpus, embeddings, embeddingModel: embedder.model },
      computed: missing.length,
      cached: keys.length - missing.length,
    };
  }

  disableEmbedder(): void {
    this.pendingEmbedder = undefined;
    this.neural = undefined;
  }

  async queryAsync(text: string, options?: { topK?: number; now?: number; asOf?: number; seedMode?: SynPPRConfig["seedMode"]; signal?: AbortSignal }): Promise<RetrievalTrace & { embeddingModel?: string }> {
    return (await this.querySnapshotAsync(text, options)).trace;
  }

  async querySnapshotAsync(text: string, options?: Parameters<MemoryService["queryAsync"]>[1]) {
    options?.signal?.throwIfAborted();
    const neural = this.neural;


    // Capture one consistent graph and its content. Awaiting the model cannot mix vectors
    // from an older revision with a graph rebuilt by a concurrent write.
    const corpus = this.indexed;
    const requestNow = this.clock(options?.now);
    const historical = options?.asOf !== undefined && options.asOf < requestNow;
    const search = historical ? retrieveAtValidityTime : retrieve;
    const config = {
      ...this.config,
      now: options?.asOf ?? requestNow,
      topK: options?.topK ?? this.config.topK,
      seedMode: neural ? options?.seedMode ?? this.config.seedMode : this.config.seedMode,
    };
    if (!neural) return { nodes: corpus.nodes, trace: search(corpus, text, { config }) };
    const encoded = await this.encodeQuery(corpus, text, neural, options?.signal);
    options?.signal?.throwIfAborted();
    return {
      nodes: corpus.nodes,
      trace: {
        ...search(encoded.corpus, text, { config, queryEmbedding: encoded.queryEmbedding }),
        embeddingModel: neural.embedder.model,
      },
    };
  }

  private async encodeQuery(corpus: IndexedCorpus, text: string, neural: NonNullable<MemoryService["neural"]>, signal?: AbortSignal) {
    let snapshot = neural.snapshots.get(corpus);
    if (!snapshot) {
      snapshot = this.embedSnapshot(corpus, neural.embedder).catch((error) => {
        neural.snapshots.delete(corpus);
        throw error;
      });
      neural.snapshots.set(corpus, snapshot);
    }

    const embedded = await snapshot;
    signal?.throwIfAborted();
    const vectors = await neural.embedder.embed([text]);
    const [queryEmbedding] = vectors;
    if (vectors.length !== 1 || !isFiniteEmbeddingVector(queryEmbedding, neural.embedder.dimensions)) {
      throw new Error(`Invalid query embedding from ${neural.embedder.model}`);
    }
    return { corpus: embedded.corpus, queryEmbedding };
  }

  pinClock(now: number): void {
    this.fixedNow = now;
  }

  /** Temporarily pin one synchronous operation without freezing subsequent reads.
   * Do not use an asynchronous callback: restore the caller's previous clock
   * before control returns to the event loop, including on a rejected write.
   */
  withPinnedClock<T>(now: number, action: () => T): T {
    const previous = this.fixedNow;
    this.fixedNow = now;
    try {
      return action();
    } finally {
      this.fixedNow = previous;
    }
  }

  refresh(now?: number): void {
    this.fixedNow = now;
    this.corpusDirty = true;
  }

  get indexed(): IndexedCorpus {
    const version = this.store.db.pragma("data_version", { simple: true }) as number;
    if (!this.corpus || this.corpusDirty || version !== this.dataVersion) {
      const { nodes, edges } = this.readCorpusRows();
      const facts = nodes.map(rowToNode);
      const links = edges.map(rowToEdge);
      let topology;
      if (this.graphSnapshot || this.lowMemory) {
        const ids = facts.map(({ id }) => id);
        topology = this.graphSnapshot?.get(ids, links, version) ?? buildPackedAdjacency(ids, links);
      }
      this.corpus = indexCorpus(facts, links, undefined, undefined, this.corpus, topology, this.lowMemory);
      this.dataVersion = version;
      this.corpusDirty = false;
    }
    return this.corpus;
  }

  // ---------------------------------------------------------------- writes

  upsert(input: UpsertInput): UpsertResult {
    const result = this.store.db.transaction((): UpsertResult => {
      const rawContent = String(input.content ?? "").trim();
      if (!rawContent) throw new Error("content is required");

      // ------------------------------------------------- sensitive data (module 14 / module 10)
      //
      // SCREENING RUNS ON THE RAW INPUT, BEFORE THE FINGERPRINT.
      //
      // The durable key identifies the sanitized storage operation. Different raw values that are removed by
      // redaction intentionally become equivalent if the remaining payload is identical. We never hash those
      // stripped values into a persistent fingerprint: a low-entropy secret could be guessed from an unsalted hash.
      // A retry across a changed screening policy can conflict; never generate a fresh key merely to retry.
      //
      // The policy is redact-and-store, not refuse. Refusing loses the fact along with the secret, and an agent that
      // cannot record "the staging database is at host db-3" because a password shared the sentence will stop
      // recording at all -- a worse outcome, because the store then holds neither the secret nor the knowledge.
      //
      // STRICT MODE IS OPT-IN. Dropping a write silently is worse than an awkward one, so refusal has to be asked for.
      const screening = screenForStorage(rawContent, { strict: this.strictScreening });
      if (screening.refuse) throw new Error(screening.reason);
      const content = screening.content;
      this.lastScreening = screening.redacted ? screening.findings : [];

      // THE WRITE CLOCK IS THE INJECTED ONE WHEN THERE IS ONE.
      //
      // This read `new Date()` unconditionally, which made every write non-deterministic: a caller that had
      // pinned `refresh(now)` for a reproducible run still got `valid_from` set to the wall clock, so a
      // subsequent `asOf(pinned)` could not see its own writes and a stored rule appeared not-yet-in-force.
      // That is the bug a handler test caught -- a guardrail written at 2026-12-09 was invisible to a query
      // pinned at 2026-06-01, and the verifier returned ALLOW while a "never deploy on a Friday" rule sat in
      // the store.
      //
      // An explicit `valid_from` still wins, which is what a future-dated fact uses.
      const now = new Date(this.fixedNow ?? Date.now()).toISOString();
      const source: SourceAuthority =
        input.source === "USER_STATED" ? "USER_STATED" : "AI_INFERRED";
      const requestedId = input.id?.trim() || undefined;
      const requestId = input.request_id;
      const explicitMemoryType = (input as { memory_type?: string }).memory_type;
      const alpha = input.inferredAlpha;
      if (alpha !== undefined && (source !== "AI_INFERRED" || !Number.isFinite(alpha) || alpha < 0 || alpha > 0.58)) {
        throw new Error("inferredAlpha must be between 0 and 0.58 for an inferred memory.");
      }
      if (input.strict_replaces !== undefined && typeof input.strict_replaces !== "boolean") {
        throw new Error("strict_replaces must be a boolean");
      }
      let fingerprint: string | undefined;
      if (requestId !== undefined) {
        if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(requestId)) throw new InvalidWriteRequestId();
        fingerprint = createHash("sha256").update(JSON.stringify([
          requestedId, content, source, Boolean(input.is_guardrail), input.valid_from,
          input.valid_to ?? null, input.recorded_at ?? null,
          String(input.session_id ?? ""), String(input.topic ?? ""), input.replaces ?? [],
          (input.links ?? []).map(({ to, kind }) => [to, kind]),
          ...(alpha === undefined ? [] : [alpha]),
          ...(input.strict_replaces === true ? ["strict_replaces"] : []),
        ])).digest("hex");
        const previous = this.store.writeRequest(requestId);
        if (previous) {
          const [recorded] = this.store.commitOps(previous.commit_id);
          if (!recorded?.after_json) throw new Error("Incomplete idempotent write history");
          // Refuse a privacy-erased key before comparing fingerprints. This
          // also prevents a legacy retained digest from becoming a guessing
          // oracle via distinct errors for correctly and incorrectly guessed text.
          if (recorded.after_json === '{"erased":true}') {
            throw new Error("privacy-erased write cannot be replayed; the fact no longer exists");
          }
          if (previous.fingerprint !== fingerprint) throw new WriteRequestKeyConflict();
          if (previous.reverted) throw new Error("request_id belongs to a rolled-back write");

          // Only the missing content is recovered from `memory_nodes` when the ledger image is redacted.
          //
          // MEASURED, NOT ASSUMED: the ledger image and the live row have IDENTICAL key sets -- alpha, content,
          // created_commit, id, invalidated_at, is_guardrail, last_activated_at, memory_type, recorded_at, session_id,
          // source_authority, topic, valid_from, valid_to, validation_count -- so a sequential retry can be served from the
          // table the row still lives in. That is what makes it possible to keep the plaintext out of the ledger, which is the
          // last of the copies listed in docs/decisions/encryption-not-wired.md.
          //
          // A redacted image (`{"erased": true}`, written by lib/erase on a privacy delete) has no `content` key at all, so
          // `content` in the parsed object is undefined. Substituting the live row is only valid when that row is the one the
          // commit wrote, which `created_commit` proves; a superseded or deleted fact falls through to the original path and
          // keeps the ledger's copy of the old values, because there the image is genuinely the only record.
          const image = JSON.parse(recorded.after_json) as Partial<MemoryNode> & { erased?: boolean };
          // Explicit privacy-erasure tombstones cannot be reconstructed from
          // live rows, even if a corrupted row claims the old commit ID.
          if (image.erased === true) throw new Error("privacy-erased write cannot be replayed; the fact no longer exists");
          const restored =
            image.content === undefined
              ? (this.store.getNode(recorded.target_id) as unknown as NodeRow | undefined)
              : undefined;
          if (image.content === undefined && restored === undefined) {
            throw new Error("privacy-erased write cannot be replayed; the fact no longer exists");
          }
          if (restored !== undefined && String(restored.created_commit) !== String(previous.commit_id)) {
            throw new Error("privacy-erased write cannot be replayed; the fact has since been rewritten");
          }

          // Later invalidation, reinforcement and other metadata changes can
          // preserve created_commit. Prefer the original ledger metadata so
          // the receipt describes the original write, not the present row.
          // Legacy images missing fields retain their previous row fallback.
          const replayed = (restored !== undefined
            ? nodeFromRow({ ...restored, ...image, content: restored.content } as unknown as Record<string, unknown>)
            : image) as MemoryNode;
          // Compare to the already-sanitized request in memory, never persist a
          // raw secret or its digest. This catches plausible but false content
          // in a corrupted after-image even when its JSON shape is valid.
          if (replayed.id !== recorded.target_id || (requestedId && replayed.id !== requestedId)
              || replayed.content !== content) {
            throw new Error("Stored idempotent write receipt is invalid; check the database integrity");
          }
          // The legacy fingerprint did not include the explicit memory type.
          // Do not change persisted fingerprints (that would break valid retries
          // across an upgrade). Reject a supplied different type by the original
          // receipt; omission continues to replay legacy keys unchanged.
          if (explicitMemoryType && String(explicitMemoryType) !== (replayed.memory_type || "SEMANTIC")) {
            throw new WriteRequestKeyConflict();
          }
          // The original and replayed serialized receipts remain identical; the
          // non-enumerable marker only controls server-side notifications.
          return Object.defineProperty({
            ...JSON.parse(previous.result_json) as Pick<UpsertResult, "superseded" | "edges" | "replacement_outcomes">,
            node: replayed,
            commit: { id: previous.commit_id, hash: previous.hash },
          }, "replayed", { value: true });
        }
      }

      const id = requestedId ?? `mem_${randomUUID()}`;
      if (input.replaces?.includes(id)) throw new Error("a memory cannot replace itself");
      const existing = this.store.getNode(id) as NodeRow | undefined;
      if (!existing && this.store.hasAllocatedId(id)) throw new Error(`Memory ID was already allocated: ${id}`);
      // A same-ID edit preserves the archive marker. Turning an archived
      // ordinary fact into a guardrail would otherwise silently hide that rule.
      if (input.is_guardrail && existing?.archived_at !== null && existing?.archived_at !== undefined) {
        throw new Error("A guardrail cannot be archived. Restore the memory before converting it to a guardrail.");
      }

      // Both clocks are validated and canonicalised before anything is written. An inverted
      // valid interval is an empty interval: the row would be stored, indexed, and never
      // answerable, which is a silent write failure rather than a loud one.
      const validity = validateValidity(
        {
          validFrom: input.valid_from ?? now,
          validTo: input.valid_to ?? null,
          recordedAt: input.recorded_at ?? now,
        },
        Date.parse(now),
      );

      if (input.strict_replaces) {
        if (existing) throw new Error("strict_replaces requires a new successor ID");
        const targets = input.replaces;
        if (!Array.isArray(targets) || !targets.length || new Set(targets).size !== targets.length ||
            targets.some(target => typeof target !== "string" || !target.trim())) {
          throw new Error("strict_replaces requires distinct nonempty replacement IDs");
        }
        const instant = Date.parse(now);
        const successor = Date.parse(validity.valid_from);
        if (successor > instant || Date.parse(validity.recorded_at) !== instant || validity.valid_to !== null) {
          throw new Error("strict_replaces requires a current open successor recorded now");
        }
        // Run against the same immediate transaction as the write. A racing
        // correction cannot pass after another has closed the predecessor.
        for (const oldId of targets) {
          const old = this.store.getNode(oldId) as NodeRow | undefined;
          if (!old) throw new StrictReplacementConflict(oldId, "not found");
          if (old.invalidated_at !== null) throw new StrictReplacementConflict(oldId, "already invalidated");
          if (old.archived_at) throw new StrictReplacementConflict(oldId, "archived");
          if (old.valid_to !== null) throw new StrictReplacementConflict(oldId, "validity already bounded");
          if (Date.parse(old.valid_from) > instant || Date.parse(old.recorded_at) > instant) {
            throw new StrictReplacementConflict(oldId, "not current");
          }
          if (!(successor > Date.parse(old.valid_from))) {
            throw new Error(`strict_replaces ${oldId}: successor must begin after predecessor`);
          }
        }
      }

      const node: MemoryNode = {
        id,
        content,
        valid_from: validity.valid_from,
        valid_to: validity.valid_to,
        recorded_at: validity.recorded_at,
        invalidated_at: null,
        source_authority: source,
        alpha: source === "USER_STATED" ? 1.0 : alpha ?? 0.6,
        validation_count: existing?.validation_count ?? 0,
        last_activated_at: existing?.last_activated_at ?? now,
        is_guardrail: Boolean(input.is_guardrail),
        session_id: String(input.session_id ?? ""),
        topic: String(input.topic ?? ""),
        // Module 09: the type is either stated or classified, never left to a default that later code has to
        // guess. A declared guardrail classifies as CONSTRAINT whatever its prose says.
        memory_type: explicitMemoryType
          ? String(explicitMemoryType)
          : classifyMemory(content, { is_guardrail: Boolean(input.is_guardrail) }).type,
        created_commit: 0,
      };

      const commit = this.store.beginCommit(
        `upsert ${id}${input.replaces?.length ? ` (replaces ${input.replaces.join(",")})` : ""}`
      );

      node.created_commit = commit.commitId;

      commit.record({
        seq: 0,
        op: existing ? "update" : "insert",
        target_kind: "node",
        target_id: id,
        before_json: existing ? this.ledgerImageBefore(existing) : null,
        after_json: this.ledgerImage(node),
      });

      this.store.upsertNode({
        ...node,
        is_guardrail: node.is_guardrail ? 1 : 0,
      } as unknown as Record<string, unknown>);

      // Supersede the nodes this one replaces, and redirect their outgoing mass here.
      const superseded: string[] = [];
      const replacement_outcomes: NonNullable<UpsertResult["replacement_outcomes"]> = [];

      for (const oldId of input.replaces ?? []) {
        const old = this.store.getNode(oldId) as NodeRow | undefined;
        if (!old) {
          replacement_outcomes.push({id:oldId,status:"not_found"});
          continue;
        }

        // MODULE 09: A TYPE MAY FORBID SUPERSESSION, and this is enforced rather than reported.
        //
        // Replacing a CONSTRAINT silently stops enforcing a rule, and the store would have recorded the act as
        // ordinary maintenance. Replacing an EPISODIC fact rewrites what happened. Both are refusals with a
        // reason the caller can act on, rather than a warning a caller can ignore.
        const permission = canSupersede(rowToNode(old), node);
        if (!permission.allowed) {
          throw new Error(`Refusing to supersede ${oldId}: ${permission.reason}`);
        }

        const oldValidTo = old.valid_to === null ? null : String(old.valid_to);
        const nextValidTo = supersededValidTo(old.valid_from, node.valid_from);

        // VALID TIME closes at the instant the successor became true, whatever the record
        // time is. This is what makes "changed at 11:00, learned at 14:05" representable.
        // It is done whenever the successor is actually later than the old fact, and skipped
        // when it is not: a successor dated BEFORE the fact it replaces cannot end it later.
        const shouldCloseValidity =
          oldValidTo === null &&
          toMillis(nextValidTo) !== null &&
          (toMillis(node.valid_from) ?? 0) > (toMillis(old.valid_from) ?? 0);

        // TRANSACTION TIME closes only when the successor is ALREADY true.
        //
        // A scheduled replacement (recorded today, true from December) must not retire the
        // current record today. Doing that closes both clocks on the old fact -- valid until
        // December, but "no longer current" right now -- and leaves the interval [now, December)
        // with no answer at all: the old fact is suppressed by its transaction clock and the new
        // one has not started. The question "when do deploys run" would have no reply for five
        // months, which is a worse failure than staleness because it is silent.
        //
        // So for a future-dated successor only the VALID clock moves. The old row stays the
        // current record and stays answerable until the successor's window opens, at which point
        // `valid_to` does the work with no further write.
        const successorIsLive = (toMillis(node.valid_from) ?? 0) <= (toMillis(node.recorded_at) ?? 0);
        const shouldCloseRecord = successorIsLive && old.invalidated_at === null;

        if (shouldCloseValidity || shouldCloseRecord) {
          const after = {
            ...old,
            valid_to: shouldCloseValidity ? nextValidTo : old.valid_to,
            invalidated_at: shouldCloseRecord ? node.recorded_at : old.invalidated_at,
          };
          commit.record({
            seq: 0,
            op: "invalidate",
            target_kind: "node",
            target_id: oldId,
            before_json: this.ledgerImageBefore(old),
            after_json: this.ledgerImage(after),
          });

          if (shouldCloseValidity) this.store.expireNode(oldId, nextValidTo);
          if (shouldCloseRecord) this.store.invalidateNode(oldId, node.recorded_at);
          superseded.push(oldId);
        }
        replacement_outcomes.push({id:oldId,status:shouldCloseValidity || shouldCloseRecord ? "superseded" : "historical_link"});

        // The REPLACED_BY edge is what the energy redirect follows. Its base weight is the
        // largest of the four kinds precisely because it points at current truth.
        this.store.recordEdgeInsert(commit, {
          from_id: oldId,
          to_id: id,
          kind: "REPLACED_BY",
          weight: 2.0,
        });

        // Keep the version index in step in the SAME transaction. A redirect table that lags the
        // graph answers "what is current" with the previous version, which is worse than not
        // having an index: it looks authoritative and is wrong.
        const redirect = this.redirects.add({
          from_id: oldId,
          to_id: id,
          effective_at: node.valid_from,
          recorded_at: node.recorded_at,
        });
        if (redirect.cycle) {
          // A cycle makes every member unanswerable. Refusing the write here keeps the database
          // in a state where `current(id)` is always defined.
          throw new Error(`Refusing a replacement that would close a cycle: ${redirect.cycle.join(" -> ")}`);
        }
      }

      let edgeCount = 0;
      for (const link of input.links ?? []) {
        const target = this.store.getNode(link.to);
        if (!target) continue;
        if (link.kind === "REPLACED_BY") {
          const cycle = this.redirects.findCycle(id, link.to);
          if (cycle) throw new Error(`Refusing a replacement that would close a cycle: ${cycle.join(" -> ")}`);
        }
        const inserted = this.store.recordEdgeInsert(commit, { from_id: id, to_id: link.to, kind: link.kind });
        if (link.kind === "REPLACED_BY" && inserted.created) {
          const redirect = this.redirects.add({
            from_id: id, to_id: link.to,
            effective_at: String(target.valid_from),
            recorded_at: String(target.recorded_at || target.valid_from),
          });
          if (redirect.cycle) throw new Error(`Refusing a replacement that would close a cycle: ${redirect.cycle.join(" -> ")}`);
        }
        edgeCount++;
      }

      if (requestId !== undefined && fingerprint !== undefined) {
        this.store.saveWriteRequest(requestId, fingerprint, commit.commitId, JSON.stringify({
          superseded, edges: edgeCount, ...(replacement_outcomes.length && {replacement_outcomes}),
        }));
      }
      return {
        node,
        superseded,
        ...(replacement_outcomes.length && {replacement_outcomes}),
        edges: edgeCount,
        commit: { id: commit.commitId, hash: commit.hash },
      };
    }).immediate();
    this.corpusDirty = true;
    return result;
  }

  /**
   * Create one typed causal edge.
   *
   * `weight` overrides the kind's default. It exists because `memory_link` exposes it, and a tool that
   * offers a parameter the service silently ignores is worse than one that omits it: the caller would
   * believe the edge carries their weight, and the transition matrix would use `φ` instead.
   */
  recordCausal(
    from: string,
    to: string,
    kind: EdgeKind,
    weight?: number,
  ): { id: number; created: boolean; commit: { id: number; hash: string } } {
    const result = this.store.db.transaction(() => {
      if (!this.store.getNode(from)) throw new Error(`no node ${from}`);
      if (!this.store.getNode(to)) throw new Error(`no node ${to}`);

      // A REPLACED_BY edge asserted directly is a version link too, so it must pass the same
      // cycle check as a supersession. Letting the raw edge through would leave the index and the
      // graph disagreeing, which `verify()` reports but nothing prevents.
      if (kind === "REPLACED_BY") {
        const cycle = this.redirects.findCycle(from, to);
        if (cycle) throw new Error(`Refusing a replacement that would close a cycle: ${cycle.join(" -> ")}`);
      }

      const commit = this.store.beginCommit(`edge ${from} -[${kind}]-> ${to}`);
      const inserted = this.store.recordEdgeInsert(commit, {
        from_id: from,
        to_id: to,
        kind,
        ...(weight === undefined ? {} : { weight }),
      });

      if (kind === "REPLACED_BY" && inserted.created) {
        const target = this.store.getNode(to)!;
        this.redirects.add({
          from_id: from,
          to_id: to,
          effective_at: String(target.valid_from),
          recorded_at: String(target.recorded_at ?? target.valid_from),
        });
      }

      return { ...inserted, commit: { id: commit.commitId, hash: commit.hash } };
    }).immediate();
    this.corpusDirty = true;
    return result;
  }

  /**
   * Reinforce after VERIFIED success.
   *
   * The caller is responsible for verifying success. This method cannot distinguish a
   * genuinely successful task from the model's claim that it succeeded, which is why the
   * MCP tool description says so explicitly rather than implying the engine knows.
   */
  /**
   * Record that these facts were confirmed again -- or, with `outcome: "failure"`, that they led somewhere bad.
   *
   * ONE METHOD FOR BOTH DIRECTIONS, because they are the same operation with an opposite sign and splitting
   * them would let one drift. The engine's `reinforce` raises activity; negative feedback lowers it by the
   * same mechanism rather than inventing an invalidation.
   *
   * NEGATIVE FEEDBACK DOES NOT INVALIDATE. A fact that contributed to a failed action may still be true --
   * "the timeout is 30s" can be accurate and still lead to a timeout. Inverting truth because an action
   * failed would be the store learning the wrong lesson, which is worse than learning nothing.
   */
  reinforceNodes(
    ids: string[],
    options: { outcome?: "success" | "failure"; note?: string } = {},
  ): { reinforced: string[]; nodes: number; edges: number; commit: { id: number; hash: string }; outcome: "success" | "failure" } {
    const outcome = options.outcome ?? "success";
    const note = options.note?.trim();
    const result = this.store.db.transaction(() => {
      const commit = this.store.beginCommit(
        `${outcome === "failure" ? "weaken" : "reinforce"} ${ids.length} node(s)${note ? `: ${note}` : ""}`,
      );

      const before = new Map<string, NodeRow>();
      for (const id of ids) {
        const row = this.store.getNode(id) as NodeRow | undefined;
        if (row) before.set(id, row);
      }

      const edgeBefore = new Map<number, Record<string, unknown>>();
      for (const row of this.store.allEdges()) {
        edgeBefore.set(Number(row.id), row);
      }

      const result = reinforce(
        this.indexed,
        ids,
        { ...this.config, now: this.fixedNow ?? Date.now() },
        { outcome },
      );

      for (const node of result.nodes) {
        const previous = before.get(node.id);
        if (!previous) continue;

        commit.record({
          seq: 0,
          op: "update",
          target_kind: "node",
          target_id: node.id,
          before_json: this.ledgerImageBefore(previous),
          after_json: this.ledgerImage(node),
        });

        this.store.upsertNode({
          ...node,
          is_guardrail: node.is_guardrail ? 1 : 0,
        } as unknown as Record<string, unknown>);
      }

      for (const edge of result.edges) {
        const previous = edgeBefore.get(edge.id);
        if (!previous) continue;

        commit.record({
          seq: 0,
          op: "update",
          target_kind: "edge",
          target_id: String(edge.id),
          before_json: this.ledgerImageBefore(previous),
          after_json: JSON.stringify(edge),
        });
      }

      // Edge updates are applied one row at a time; a single prepared statement reused in a
      // loop is the correct shape here, not a batch, because each row has its own values.
      const update = this.store.db.prepare(
        "UPDATE memory_edges SET weight = ?, coactivation_count = ? WHERE id = ?"
      );
      for (const edge of result.edges) {
        update.run(edge.weight, edge.coactivation_count, edge.id);
      }

      return {
        reinforced: result.nodes.map(node => node.id),
        nodes: result.nodes.length,
        edges: result.edges.length,
        commit: { id: commit.commitId, hash: commit.hash },
        outcome,
      };
    }).immediate();
    this.corpusDirty = true;
    return result;
  }

  /**
   * Bulk load, for seeding a corpus.
   *
   * This method writes every row inside one commit and refreshes the corpus once.
   */
  bulkLoad(
    rows: {
      id: string;
      content: string;
      source?: SourceAuthority;
      is_guardrail?: boolean;
      session_id?: string;
      topic?: string;
      valid_from?: string;
      valid_to?: string | null;
      recorded_at?: string;
    }[]
  ): number {
    this.store.db.transaction(() => {
      const commit = this.store.beginCommit(`bulk load ${rows.length} memories`);
      const now = new Date().toISOString();
      for (const row of rows) {
        const before = this.store.getNode(row.id);
        if (row.is_guardrail && before?.archived_at !== null && before?.archived_at !== undefined) {
          throw new Error("A guardrail cannot be archived. Restore the memory before converting it to a guardrail.");
        }
        if (!before && this.store.hasAllocatedId(row.id)) {
          throw new Error(`Memory ID was already allocated: ${row.id}`);
        }
        const source = row.source === "USER_STATED" ? "USER_STATED" : "AI_INFERRED";
        const at = row.valid_from ?? now;
        const validity = validateValidity(
          { validFrom: at, validTo: row.valid_to ?? null, recordedAt: row.recorded_at ?? at },
          Date.parse(at),
        );
        const after = {
          id: row.id,
          content: row.content,
          valid_from: validity.valid_from,
          valid_to: validity.valid_to,
          recorded_at: validity.recorded_at,
          invalidated_at: null,
          source_authority: source,
          alpha: source === "USER_STATED" ? 1 : 0.6,
          validation_count: 0,
          last_activated_at: at,
          is_guardrail: row.is_guardrail ? 1 : 0,
          session_id: String(row.session_id ?? ""),
          topic: String(row.topic ?? ""),
          created_commit: commit.commitId,
        };

        this.store.upsertNode(after, before);
        commit.record({
          seq: 0,
          op: before ? "update" : "insert",
          target_kind: "node",
          target_id: row.id,
          before_json: before ? this.ledgerImageBefore(before) : null,
          after_json: this.ledgerImage(after),
        });
      }
    }).immediate();

    this.corpusDirty = true;
    return rows.length;
  }

  /**
   * Close facts, in one commit.
   *
   * Two independent effects, and the default is BOTH:
   *
   *   validity closes      the fact stopped being true at `at` (the world moved)
   *   record closes        this version is no longer our current record (we moved on)
   *
   * A supersession does both, and that is what a caller means when they say "this fact is
   * done". `invalidate: false` closes only the valid clock, which is the expiry case: a
   * policy that lapsed on Friday and was never replaced.
   *
   * Getting the default wrong is not cosmetic. Closing only the valid clock leaves
   * `invalidated_at` null, and every consumer that consults the transaction clock alone --
   * including the fair BM25 baseline, and v1-era rows -- keeps treating the row as live. That
   * mistake produced a 32% stale-leak reading on a system whose whole point is that it cannot
   * leak, so the default is the one that closes both.
   */
  bulkInvalidate(entries: { id: string; at: string; invalidate?: boolean }[]): number {
    this.store.db.transaction(() => {
      const commit = this.store.beginCommit(`invalidate ${entries.length} memories`);
      const recordedAt = new Date().toISOString();
      let changed = 0;
      for (const entry of entries) {
        const before = this.store.getNode(entry.id);
        if (!before) continue;

        const validTo = canonicalInstant(entry.at);
        const closeValidity = before.valid_to === null;
        const closeRecord = entry.invalidate !== false && before.invalidated_at === null;
        if (!closeValidity && !closeRecord) continue;

        const after = {
          ...before,
          valid_to: closeValidity ? validTo : before.valid_to,
          invalidated_at: closeRecord ? recordedAt : before.invalidated_at,
        };
        if (closeValidity) this.store.expireNode(entry.id, validTo);
        if (closeRecord) this.store.invalidateNode(entry.id, recordedAt);

        commit.record({
          seq: 0,
          op: "invalidate",
          target_kind: "node",
          target_id: entry.id,
          before_json: this.ledgerImageBefore(before),
          after_json: this.ledgerImage(after),
        });
        changed++;
      }
      return changed;
    }).immediate();

    this.corpusDirty = true;
    return entries.length;
  }

  /** Create many edges in one commit. Unknown endpoints are skipped. */
  /**
   * Create causal edges.
   *
   * `weight` is the stored Hebbian strength the transition matrix multiplies by. It defaults to the
   * type's base φ, which is what an edge with no history should carry.
   *
   * Accepting it here rather than only through `reinforce()` matters for imports and for tests: a
   * caller reconstructing a graph from another system knows how strongly a relationship was
   * established, and the alternative is to write the edge and then call reinforce() a number of times
   * to fake it. Before this parameter existed the value was silently dropped, which made every
   * "competing edges with different strengths" fixture identical.
   */
  bulkLink(links: { from: string; to: string; kind: EdgeKind; weight?: number }[]): number {
    const created = this.store.db.transaction(() => {
      const commit = this.store.beginCommit(`link ${links.length} edges`);
      let count = 0;
      for (const link of links) {
        if (!this.store.getNode(link.from) || !this.store.getNode(link.to)) continue;
        if (link.kind === "REPLACED_BY") {
          const cycle = this.redirects.findCycle(link.from, link.to);
          if (cycle) throw new Error(`Refusing a replacement that would close a cycle: ${cycle.join(" -> ")}`);
        }
        const { created } = this.store.recordEdgeInsert(commit, {
          from_id: link.from,
          to_id: link.to,
          kind: link.kind,
          weight: link.weight ?? EDGE_PHI[link.kind] ?? 1,
        });
        if (!created) continue;
        count++;
        if (link.kind === "REPLACED_BY") {
          const target = this.store.getNode(link.to)!;
          this.redirects.add({
            from_id: link.from,
            to_id: link.to,
            effective_at: String(target.valid_from),
            recorded_at: String(target.recorded_at ?? target.valid_from),
          });
        }
      }
      return count;
    }).immediate();

    this.corpusDirty = true;
    return created;
  }

  // ---------------------------------------------------------------- reads

  /**
   * Route one question and retrieve through the plan.
   *
   * The plan is returned alongside the trace so a caller can see WHY a question took the path it did.
   * That is not observability decoration: a router whose decision is invisible cannot be debugged when
   * it misroutes, and the reasons array is the only artifact that distinguishes "the walk found nothing"
   * from "the walk never ran".
   *
   * Guardrails are added to the candidate set for every plan that requires them, at full weight and
   * independent of rank. A rule that is only included when it ranks is a rule retrieval can silently
   * drop, and the failure is an agent performing a destructive action with no warning.
   */
  routeQuery(
    text: string,
    options: { topK?: number; now?: number; asOf?: number; latencyBudgetMs?: number; router?: RouterOptions } = {},
  ): { trace: RetrievalTrace; plan: RoutePlan } {
    const now = options.now ?? this.fixedNow ?? Date.now();
    const plan = route(
      text,
      {
        nodeCount: this.indexed.nodes.size,
        edgeCount: this.indexed.edges.length,
        now,
        hasEmbedder: this.neural !== undefined,
        latencyBudgetMs: options.latencyBudgetMs,
      },
      options.router,
    );

    const config = configForPlan(plan, {
      ...this.config,
      now: options.asOf ?? now,
      topK: options.topK ?? this.config.topK,
    });

    const historical = options.asOf !== undefined && options.asOf < now;
    let trace = historical ? retrieveAtValidityTime(this.indexed, text, { config }) : retrieve(this.indexed, text, { config });

    // A lexical auto plan can already expose a real redirect in its own trace,
    // but its seed-only local graph omits the replacement destination. Rescue
    // that exact reachable version only when no factual hit exists. Never
    // silently widen a forced mode or a latency-constrained request.
    if (!historical && options.asOf === undefined && !options.router?.force &&
        !options.latencyBudgetMs && !options.router?.latencyBudgetMs &&
        !plan.paths.some(({path}) => path === "graph") &&
        !trace.ranked.some(({node}) => !node.is_guardrail)) {
      const best = [...trace.seeds].sort((a,b) => b.seedScore-a.seedScore || a.id.localeCompare(b.id))[0];
      const source = best && this.indexed.nodes.get(best.id);
      const redirect = best && trace.redirects.find(({from,energy}) => from === best.id && energy > 0);
      const destination = redirect && this.indexed.nodes.get(redirect.to);
      const oldTerms = new Set(source ? tokenize(source.content) : []);
      const nodesNeeded = trace.seeds.length + 1;
      if (source && destination && redirect && !destination.is_guardrail &&
          !isCurrentlyTrue(source, now) && isCurrentlyTrue(destination, now) &&
          tokenize(text).some(token => oldTerms.has(token)) &&
          nodesNeeded <= (options.router?.fullWalkNodeLimit ?? 20_000)) {
        const fallback = retrieve(this.indexed, text, {
          config: {...config, local: { maxHops:0, maxNodes:nodesNeeded, include:[redirect.to] }},
        });
        if (fallback.ranked.some(hit => hit.node.id === redirect.to)) {
          plan.paths.push({path:"redirect",weight:1,limit:config.topK});
          plan.paths.sort((a,b) => b.weight-a.weight || a.path.localeCompare(b.path));
          plan.nodeBudget=nodesNeeded;
          plan.maxHops=0;
          plan.local=true;
          plan.reasons.push("strongest old-vocabulary seed has a verified live replacement; included its resolved terminal in the bounded graph");
          trace=fallback;
        }
      }
    }
    if (options.asOf !== undefined || !requiresGuardrails(plan)) return { trace, plan };

    const ranked = [...trace.ranked];
    const present = new Set(ranked.map((entry) => entry.node.id));
    const guardrails = liveGuardrails(this.indexed.nodes.values(), now).filter(
      (node) => !present.has(node.id),
    );

    for (const node of guardrails) {
      ranked.push({
        node,
        // Full weight is deliberate. A guardrail is not competing for a slot; it is being added because
        // it must be in the context whether or not it ranked.
        score: 1,
        rawScore: 1,
        seedScore: 0,
        activity: 1,
        via: "guardrail (route rule)",
      });
    }

    return {
      trace: { ...trace, ranked: ranked.slice(0, Math.max(config.topK, ranked.length)) },
      plan,
    };
  }

  /** Opt-in current-time inspection only. Never called by search or compilation.
   * Capture the same selected database snapshot as retrieval and apply exact
   * topic/session filtering inside the diagnostic (including every path hop). */
  replacementEvidence(query: string, options: ReplacementEvidenceOptions = {}) {
    const now = this.clock(options.now);
    return inspectStoredReplacementEvidence(this.indexed, query, { ...options, now });
  }

  async executeRoute(
    text: string,
    options: RouteExecutionOptions = {},
  ) {
    options.signal?.throwIfAborted();
    return this.executeOnSnapshot(text, options, this.indexed);
  }

  private async executeOnSnapshot(text: string, options: RouteExecutionOptions, base: IndexedCorpus) {
    const now = this.clock(options.now);
    const scoped = options.topic !== undefined || options.sessionId !== undefined;
    let original = base;
    if (scoped) {
      const nodes = [...base.nodes.values()].filter((node) =>
        (options.topic === undefined || node.topic === options.topic) &&
        (options.sessionId === undefined || node.session_id === options.sessionId),
      );
      const ids = new Set(nodes.map(({ id }) => id));
      const edges = base.edges.filter(({ from_id, to_id }) => ids.has(from_id) && ids.has(to_id));
      const topology = this.lowMemory ? buildPackedAdjacency([...ids], edges) : undefined;
      original = indexCorpus(nodes, edges, undefined, undefined, undefined, topology, this.lowMemory);
    }
    const neural = this.neural;
    const topK = Math.max(1, Math.trunc(options.topK ?? this.config.topK));
    const plan = route(text, {
      nodeCount: original.nodes.size,
      edgeCount: original.edges.length,
      now,
      hasEmbedder: neural !== undefined,
      latencyBudgetMs: options.latencyBudgetMs,
    }, { candidateLimit: Math.max(30, topK), ...options.router });
    const adaptive = options.router?.force === undefined;
    if (adaptive && options.useFeedback) applyRouteFeedback(this.store.db, plan);
    const fullWalkLimit = options.router?.fullWalkNodeLimit ?? 20_000;
    if (adaptive && !options.latencyBudgetMs && !options.router?.latencyBudgetMs &&
        plan.paths.some(({ path }) => path === "graph") &&
        original.nodes.size > plan.nodeBudget && original.nodes.size <= fullWalkLimit &&
        (plan.intent === "causal" || plan.intent === "relational" || plan.intent === "procedural")) {
      plan.local = false;
      plan.nodeBudget = original.nodes.size;
      plan.reasons.push("structural query uses the full graph within the walk limit");
    }
    if (!plan.local && plan.nodeBudget > 0 && original.nodes.size > plan.nodeBudget) {
      plan.local = true;
      plan.reasons.push(`graph walk limited to the planned ${plan.nodeBudget} nodes`);
    }

    const effectiveTime = options.asOf ?? plan.temporal?.at;
    const config = { ...this.config, now: effectiveTime ?? now, topK, seedMode: "blended" as const };
    let corpus = original;
    let queryEmbedding: Float32Array | undefined;
    let embeddingFailed = false;
    let indexVectors: ReadonlyMap<string, Float32Array> | undefined;
    if (neural && plan.paths.some(({ path }) => path === "vector")) {
      try {
        const encoded = await this.encodeQuery(base, text, neural, options.signal);
        queryEmbedding = encoded.queryEmbedding;
        const vectors = encoded.corpus.embeddings!;
        indexVectors = vectors;
        corpus = scoped ? {
          ...original,
          embeddings: new Map([...original.nodes.keys()].map((id) => [id, vectors.get(id)!])),
          embeddingModel: encoded.corpus.embeddingModel,
        } : encoded.corpus;
      } catch {
        options.signal?.throwIfAborted();
        embeddingFailed = true;
        plan.reasons.push("dense encoding failed: remaining paths are still available");
      }
    }

    options.signal?.throwIfAborted();
    const result = executeRetrievalPlan(corpus, text, plan, config, {
      hanBM25: effectiveTime === undefined && (options.hanBM25 ?? process.env.CORTEXDB_HAN_BM25 === "1"),
      historical: effectiveTime !== undefined && effectiveTime < now,
      adaptive,
      queryEmbedding,
      embeddingFailed,
      vectorIndex: options.vectorIndex ?? (scoped ? "exact" : undefined),
      indexVectors,
    });
    const fused = result.fused.slice(0, topK);
    const execution: PathExecution[] = result.paths.map(({ path, weight, status, candidates, tookMs }) => ({
      path, weight, status: status ?? "executed", candidates: candidates.length, tookMs,
    }));
    return { ranked: toScoredNodes(fused, original.nodes), fused, plan, execution, now: config.now, nodes: original.nodes };
  }

  /**
   * Retrieval, PURE. This returns what the query reached, and nothing else.
   *
   * WHY GUARDRAILS ARE NOT APPENDED HERE. The obvious way to make ADR-0004 true on this path is to append every live
   * guardrail to `ranked`. Measured, that costs 0.98 points of Recall@10 on the 510-query benchmark (96.67% -> 95.69%),
   * because each injected rule occupies a top-ten slot and displaces a fact that the query actually asked for.
   *
   * The mistake was treating a safety requirement as a ranking decision. A guardrail is not competing for a slot -- it is
   * being added because it must be in the CONTEXT. So the injection belongs where the context is assembled, which is the
   * compiler, and the compiler already has a dedicated CRITICAL_CONSTRAINTS block that is costed separately from facts.
   * `withGuardrails` below is that injection point, and `compileForResponse` and `compileContext` both use it.
   *
   * This keeps the two concerns where they belong: `ranked` answers "what did the query reach", which is what recall
   * measures, and the compiled context answers "what does the agent see", which is what the safety floor governs.
   */
  query(text: string, options?: { topK?: number; now?: number; asOf?: number }): RetrievalTrace {
    const config: SynPPRConfig = {
      ...this.config,
      now: options?.asOf ?? this.clock(options?.now),
      topK: options?.topK ?? this.config.topK,
    };

    return options?.asOf !== undefined && options.asOf < this.clock(options.now)
      ? retrieveAtValidityTime(this.indexed, text, { config }) : retrieve(this.indexed, text, { config });
  }

  /**
   * The ranked list plus every live guardrail that is not already in it.
   *
   * Used by the compilation paths and NOT by `query()`, for the measured reason above. Deduplicating on id matters: a rule
   * that did rank must not appear twice, once at its score and once at weight 1, or the compiler charges it twice against
   * the token budget and the caller sees the same rule in two blocks.
   *
   * Full weight rather than a boost, because a guardrail is not competing: it is present because it must be. This is the
   * same choice `routeQuery` already made, so the two paths now agree by construction.
   */
  /**
   * The row image written to the commit ledger.
   *
   * WHY THIS EXISTS. `commit_ops.after_json` / `before_json` hold a full node row, `content` included -- measured key-for-key
   * identical to a `memory_nodes` row. That is the LAST of the plaintext copies listed in
   * docs/decisions/encryption-not-wired.md, and it is recoverable rather than required: rollback needs the row to restore, and
   * idempotent replay needs the node to return, and both can be served from the values here plus the fact that the live row is
   * the same one. The text itself is the only field the ledger does not need, so it is the only one dropped.
   *
   * `content: undefined` is deliberate rather than an empty string. A redacted image has NO `content` key, which is the
   * signal the idempotency path reads to know it must reconstruct the node from `memory_nodes` instead of trusting the ledger.
   * An empty string would look like a fact whose text is empty, which is a different and wrong thing.
   */
  private ledgerImage(row: Record<string, unknown> | NodeRow | Partial<MemoryNode>): string {
    if (this.redactLedgerContent !== true) return JSON.stringify(row);
    const { content: _content, ...rest } = row as Record<string, unknown>;
    return JSON.stringify(rest);
  }

  /**
   * The PRE-write image. Its text is ENCRYPTED rather than dropped, and the distinction is the whole point.
   *
   * `before_json` describes a state that stops existing when the write lands, so its `content` is the only record of what was
   * there before. Dropping it (which `redactLedgerContent` does to after-images) would make rollback restore the wrong value --
   * measured twice: first `Missing named parameter "content"`, then `undone: 1` with the row still holding the NEW text.
   *
   * AN EARLIER VERSION OF THIS COMMENT SAID THE TEXT HAD TO STAY READABLE, and that was true only while no key existed. A key
   * does exist here, so the honest choice is neither "keep plaintext" nor "lose undo": it is to seal the field. Rollback
   * decrypts it on the way back in, so undo restores exactly what was there, and a reader of the database file sees ciphertext.
   *
   * The value stays under the same key name in the same JSON object, so every existing reader keeps working: the only difference
   * is that `content` is a sealed string rather than readable text.
   */
  private ledgerImageBefore(row: Record<string, unknown> | NodeRow | Partial<MemoryNode>): string {
    const key = this.store.encryptionKeyForLedger;
    if (key === undefined) return JSON.stringify(row);
    const record = row as Record<string, unknown>;
    if (typeof record.content !== "string") return JSON.stringify(row);
    return JSON.stringify({ ...record, content: encryptText(record.content, key) });
  }


  /**
   * Whether this database's fact text is actually encrypted, and if not, where the other copies are.
   *
   * WHY THIS REPORT EXISTS RATHER THAN A BOOLEAN ON THE OPTIONS. Encryption covers exactly one column, `memory_nodes.content`.
   * Two other places can hold the same text -- the FTS table (with its FTS5 shadow table) and the ledger's row images -- and
   * each is removed by a DIFFERENT option. A caller who set `encryptionKey` and believed themselves covered, while leaving
   * `fullTextIndex` at its default, would have an encrypted primary column and two plaintext copies beside it. That is the
   * false assurance `docs/decisions/encryption-not-wired.md` is about, so the answer is computed from the FILE, not from the
   * options.
   *
   * `complete: true` means every copy found was marked encrypted. It does not mean the encryption is adequate for a threat
   * model -- ids, timestamps, topics and edges are still readable, as that ADR states at length.
   */
  encryptionCoverage(): {
    complete: boolean;
    encrypted: boolean;
    copies: { where: string; encrypted: boolean; rows: number }[];
    uncovered: string[];
  } {
    const db = this.store.db;
    const key = this.store.encryptionKeyPresent;

    const copies: { where: string; encrypted: boolean; rows: number }[] = [];

    const countNodes = db.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN content LIKE 'cdbe1:%' THEN 1 ELSE 0 END) AS enc FROM memory_nodes").get() as {
      n: number;
      enc: number | null;
    };
    copies.push({ where: "memory_nodes.content", encrypted: (countNodes.enc ?? 0) === countNodes.n && countNodes.n > 0, rows: countNodes.n });

    // Only present if the caller left the FTS index on. Asked of the database, because `probeFts` is the authority.
    try {
      const fts = db.prepare("SELECT COUNT(*) AS n FROM memory_fts").get() as { n: number };
      copies.push({ where: "memory_fts.content", encrypted: false, rows: fts.n });
    } catch {
      // No FTS table: nothing to report, which is the good case.
    }

    // Ledger images are JSON, so a redacted one still parses; an unredacted one carries `content` verbatim.
    //
    // AFTER-images are redacted, not encrypted: `redactLedgerContent` removes the key entirely, and the replay path reconstructs
    // from the live row. So an after-image that still HAS a `content` key is an uncovered copy.
    const ledger = db
      .prepare("SELECT COUNT(*) AS n FROM commit_ops WHERE after_json IS NOT NULL AND after_json LIKE '%\"content\":%'")
      .get() as { n: number };
    copies.push({ where: "commit_ops.after_json", encrypted: false, rows: ledger.n });

    // BEFORE-images cannot be redacted -- they are the only record of the previous value -- so they are SEALED instead. Reported
    // separately because the two images are covered by different mechanisms, and lumping them would hide a half-sealed ledger:
    // an image with a `content` key that is not ciphertext is a readable copy whether the option was on or a rotation ran.
    const before = db
      .prepare(
        "SELECT COUNT(*) AS n, SUM(CASE WHEN before_json LIKE '%\"content\":\"cdbe1:%' THEN 1 ELSE 0 END) AS sealed " +
          "FROM commit_ops WHERE before_json IS NOT NULL AND before_json LIKE '%\"content\":%'",
      )
      .get() as { n: number; sealed: number | null };
    copies.push({ where: "commit_ops.before_json", encrypted: before.n === 0 || (before.sealed ?? 0) === before.n, rows: before.n });
    copies.push({ where: "memory_embeddings.vector", ...this.store.embeddingEncryptionCoverage() });

    const uncovered = copies.filter((copy) => copy.rows > 0 && !copy.encrypted).map((copy) => copy.where);
    return { complete: uncovered.length === 0, encrypted: key, copies, uncovered };
  }

  private withGuardrails(ranked: ScoredNode[], now: number, nodes = this.indexed.nodes): ScoredNode[] {
    const current = liveGuardrails(nodes.values(), now);
    const currentIds = new Set(current.map(node => node.id));
    const currentRanked = ranked.filter(({node}) => !node.is_guardrail || currentIds.has(node.id));
    const present = new Set(currentRanked.map((entry) => entry.node.id));
    const missing = current.filter((node) => !present.has(node.id));
    if (missing.length === 0) return currentRanked;

    return [
      ...currentRanked,
      ...missing.map((node) => ({
        node,
        score: 1,
        rawScore: 1,
        seedScore: 0,
        activity: 1,
        via: "guardrail (injected for the context)",
      })),
    ];
  }

  /**
   * Compile a context against a budget for the WHOLE response (module 13).
   *
   * `compileContext` returns the memory block and applies the ceiling to that block alone. This method is
   * what an MCP client should call: the ceiling applies to the serialised response, so a caller asking for
   * 2,000 tokens cannot receive 3,400 because the provenance metadata was not counted.
   */
  compileForResponse(
    text: string,
    options: CompilerV2Options & { now?: number; asOf?: number; topK?: number },
  ): BudgetedContext & { trace: RetrievalTrace } {
    const trace = this.query(text, {
      topK: options.topK ?? Math.max(options.maxTokens, 50),
      now: options.now,
      asOf: options.asOf,
    });
    // The context gets the rules; the trace keeps the pure ranking, so a recall measurement over `trace.ranked` still
    // describes retrieval rather than retrieval-plus-policy.
    const compiled = compileResponseBudget(this.withGuardrails(trace.ranked, this.clock(options.now)), options);
    return { ...compiled, trace };
  }

  /** The same, through the router, so the plan and the budget apply together. */
  compileRouteForResponse(
    text: string,
    options: CompilerV2Options & { now?: number; asOf?: number; topK?: number; latencyBudgetMs?: number; router?: RouterOptions },
  ): BudgetedContext & { trace: RetrievalTrace; plan: RoutePlan } {
    const { trace, plan } = this.routeQuery(text, {
      topK: options.topK ?? Math.max(options.maxTokens, 50),
      now: options.now,
      asOf: options.asOf,
      latencyBudgetMs: options.latencyBudgetMs,
      router: options.router,
    });
    return { ...compileResponseBudget(this.withGuardrails(trace.ranked, this.clock(options.now)), options), trace, plan };
  }

  async compilePlanForResponse(
    text: string,
    options: CompilerV2Options & RouteExecutionOptions,
  ) {
    options.signal?.throwIfAborted();
    // Topic/session narrow facts. Active project rules remain mandatory.
    const snapshot = this.indexed;
    const routed = await this.executeOnSnapshot(text, options, snapshot);
    const policyNow = this.clock(options.now);
    const live = new Set(liveGuardrails(snapshot.nodes.values(), policyNow).map(({ id }) => id));
    const ranked = routed.ranked.filter(({ node }) => !node.is_guardrail || live.has(node.id));
    return {
      ...compileResponseBudget(this.withGuardrails(ranked, policyNow, snapshot.nodes), options),
      plan: routed.plan,
      execution: routed.execution,
    };
  }

  async compileBlendedForResponse(text: string, options: CompilerV2Options & { now?: number; asOf?: number; topK?: number; signal?: AbortSignal }) {
    const now = this.clock(options.now);
    const { nodes, trace } = await this.querySnapshotAsync(text, { now, asOf: options.asOf, topK: options.topK, seedMode: "blended", signal: options.signal });
    return compileResponseBudget(this.withGuardrails(trace.ranked, now, nodes), options);
  }

  compileContext(
    text: string,
    options: CompilerOptions & { now?: number }
  ): CompiledContext & { trace: RetrievalTrace } {
    const trace = this.query(text, {
      topK: Math.max(options.maxTokens, 50),
      now: options.now,
    });
    const compiled = compile(this.withGuardrails(trace.ranked, this.clock(options.now)), options);
    return { ...compiled, trace };
  }

  async compileContextAsync(
    text: string,
    options: CompilerOptions & { now?: number }
  ): Promise<CompiledContext & { trace: RetrievalTrace }> {
    const now = this.clock(options.now);
    const { nodes, trace } = await this.querySnapshotAsync(text, {
      topK: Math.max(options.maxTokens, 50),
      now,
    });
    return { ...compile(this.withGuardrails(trace.ranked, now, nodes), options), trace };
  }

  /** Per-iteration damping trace, for the inspector's graph-walk panel. */
  explain(text: string): {
    query: string;
    iterations: number;
    frames: { iteration: number; residual: number; mass: number; top: string }[];
    redirects: { from: string; to: string; energy: number }[];
    seeds: { id: string; seedScore: number; activity: number }[];
  } {
    // The frames come from the SAME solve that produced the ranking.
    //
    // An earlier version called query() and then ran traceIterations() again with
    // `trace.seeds`. That is a different computation: the seeds in a trace are already
    // L1-normalised, and traceIterations normalises again, so the residual curve shown in
    // the UI did not describe the solve whose results were displayed. The inspector showed
    // a final residual of 1.7e-6 next to a reported 7.75e-2 from the same query.
    const trace = this.query(text);

    return {
      query: text,
      iterations: trace.iterations,
      frames: trace.frames,
      redirects: trace.redirects,
      seeds: trace.seeds,
    };
  }

  // ---------------------------------------------------------------- temporal reads

  /** The engine clock. Fixed for benchmarks and tests, wall clock otherwise. */
  clock(now?: number): number {
    return now ?? this.fixedNow ?? Date.now();
  }

  verifyStoredAction(request: PolicyRequest) {
    const builtinIds = new Set(BUILTIN_GUARDRAILS.map((rule) => rule.id));
    const nodes = this.store.activeGuardrailRows().map(nodeFromRow).filter((node) => !builtinIds.has(node.id));
    return evaluatePolicy(request, [
      ...BUILTIN_GUARDRAILS.map((rule) => ({ ...rule, effect: "block" as const })),
      ...rulesFromMemories(nodes, request.now),
    ]);
  }

  allNodesAsNodes(options:{includePaused?:boolean}={}): MemoryNode[] {
    return this.store.db.transaction(()=>{
      const paused=options.includePaused?undefined:this.store.pausedSessions();
      const rows=this.store.allNodes() as unknown as NodeRow[];
      return (paused?.size?rows.filter(row=>row.is_guardrail||!paused.has(row.session_id)):rows).map(rowToNode);
    })();
  }

  /**
   * Every version the database believed at `transactionTime` that described `validTime`.
   *
   * This is the query v1 could not answer, and the reason both clocks are needed:
   * "what did we know on Tuesday about last November" has no single instant to filter on.
   * Passing `transactionTime: null` asks for CURRENT belief, which is the ordinary case.
   */
  asOf(coordinate: {
    validTime: number | string;
    transactionTime?: number | string | null;
    topic?: string;
  }): { node: MemoryNode; verdict: string }[] {
    const validTime = canonicalMillis(coordinate.validTime);
    const transactionTime = coordinate.transactionTime === null || coordinate.transactionTime === undefined
      ? null
      : canonicalMillis(coordinate.transactionTime);

    const nodes = this.allNodesAsNodes();
    const results: { node: MemoryNode; verdict: string }[] = [];

    for (const node of nodes) {
      if (coordinate.topic !== undefined && node.topic !== coordinate.topic) continue;
      if (!isAnswerableAt(node, { validTime, transactionTime })) continue;
      results.push({
        node,
        verdict: node.invalidated_at === null
          ? "current record"
          : `superseded at ${node.invalidated_at}`,
      });
    }

    return results.sort((a, b) => {
      const delta = Date.parse(a.node.valid_from) - Date.parse(b.node.valid_from);
      if (delta !== 0) return delta;
      return a.node.id.localeCompare(b.node.id);
    });
  }

  /**
   * Versions of one fact, oldest valid time first, with both clocks and durations.
   *
   * `graph.includesSuccesors` follows REPLACED_BY so a caller can show the whole evolution
   * ("we said 30s, then 90s, then 5m") instead of a single row.
   */
  history(id: string, options: { now?: number; followReplacements?: boolean } = {}): {
    versions: TimelineEntry[];
    replacements: string[];
    conflicts: ConflictPair[];
  } {
    const reference = this.clock(options.now);
    const ids = new Set<string>([id]);

    if (options.followReplacements !== false) {
      let frontier = [id];
      const seen = new Set<string>([id]);
      while (frontier.length > 0 && seen.size < 4096) {
        const next: string[] = [];
        for (const current of frontier) {
          for (const edge of this.indexed.outEdges.get(current) ?? []) {
            if (edge.kind !== "REPLACED_BY") continue;
            if (seen.has(edge.to_id)) continue;
            seen.add(edge.to_id);
            ids.add(edge.to_id);
            next.push(edge.to_id);
          }
        }
        frontier = next;
      }
    }

    const nodes = this.allNodesAsNodes().filter((node) => ids.has(node.id));
    return {
      versions: buildTimeline(nodes, reference),
      replacements: [...ids].filter((entry) => entry !== id).sort(),
      conflicts: detectConflicts(nodes, reference),
    };
  }

  /**
   * Facts whose valid time is still open while a LATER version of the same topic exists.
   *
   * A supersession that closed only the transaction clock leaves both versions true at once.
   * That is not a cosmetic issue: `asOf` would return two answers for one question, and which
   * one retrieval surfaced would depend on ranking rather than on truth.
   */
  conflicts(options: { now?: number; topic?: string } = {}): ConflictPair[] {
    const reference = this.clock(options.now);
    const nodes = this.allNodesAsNodes()
      .filter((node) => options.topic === undefined || node.topic === options.topic);
    return detectConflicts(nodes, reference);
  }

  /** Activity weight per node at the engine clock, including rows with closed validity. */
  timeline(selection?: readonly string[]): {
    id: string;
    content: string;
    valid_from: string;
    valid_to: string | null;
    recorded_at: string;
    invalidated_at: string | null;
    topic: string;
    is_guardrail: boolean;
    activity: number;
    current: boolean;
    future: boolean;
  }[] {
    const reference = this.clock();
    const nodes=selection?selection.flatMap(id=>{
      const row=this.store.getNode(id);
      return row?[nodeFromRow(row)]:[];
    }):this.allNodesAsNodes();
    return nodes
      .map((node) => ({
        id: node.id,
        content: node.content,
        valid_from: node.valid_from,
        valid_to: node.valid_to,
        recorded_at: node.recorded_at,
        invalidated_at: node.invalidated_at,
        topic: node.topic,
        is_guardrail: node.is_guardrail,
        activity: activityWeight({ ...node, valid_to: node.valid_to }, { ...this.config, now: reference }),
        current: isCurrentlyTrue(node, reference),
        future: (toMillis(node.valid_from) ?? 0) > reference,
      }))
      .sort((a, b) => Date.parse(b.valid_from) - Date.parse(a.valid_from));
  }

  /** Versions grouped by topic, for the timeline panel. */
  topicTimelines(options: { now?: number; topic?: string } = {}): Record<string, TimelineEntry[]> {
    const reference = this.clock(options.now);
    const nodes = this.allNodesAsNodes()
      .filter((node) => options.topic === undefined || node.topic === options.topic);
    const byTopic = new Map<string, MemoryNode[]>();
    for (const node of nodes) {
      const list = byTopic.get(node.topic) ?? [];
      list.push(node);
      byTopic.set(node.topic, list);
    }
    const result: Record<string, TimelineEntry[]> = Object.create(null);
    for (const [topic, list] of [...byTopic.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      result[topic] = buildTimeline(list, reference);
    }
    return result;
  }

  log(limit = 50) {
    return this.store.log(limit);
  }

  diff(commitId: number) {
    const ops = this.store.commitOps(commitId);
    const paused=this.store.pausedSessions();
    const commit = this.store
      .db.prepare("SELECT * FROM memory_commits WHERE id = ?")
      .get(commitId) as Record<string, unknown> | undefined;

    return {
      commit,
      changes: ops.map((op) => {
        const before = op.before_json ? JSON.parse(op.before_json) : null;
        const after = op.after_json ? JSON.parse(op.after_json) : null;

        let summary = `${op.op} ${op.target_kind} ${op.target_id}`;
        if(paused.has(before?.session_id)||paused.has(after?.session_id)){
          return {op:op.op,kind:op.target_kind,target:op.target_id,summary};
        }
        if (op.op === "insert" && after?.content) summary = `+ ${String(after.content).slice(0, 120)}`;
        else if (op.op === "invalidate" && before?.content)
          summary = `~ ${String(before.content).slice(0, 120)} (superseded)`;
        else if (op.op === "update" && after?.content)
          summary = `~ ${op.target_id}: ${String(before?.content ?? "").slice(0, 60)} -> ${String(after.content).slice(0, 60)}`;

        return { op: op.op, kind: op.target_kind, target: op.target_id, summary };
      }),
    };
  }

  rollback(commitId: number) {
    const result = this.store.rollback(commitId);
    this.corpusDirty = true;
    // `memory_redirects` rows cascade away with their nodes, so the table self-heals; the
    // in-memory snapshot does not, and a stale one answers `current()` with a deleted node.
    this.redirects.reset();
    return result;
  }

  /**
   * Walk the causal graph from one fact (module 16, `memory_related`).
   *
   * Breadth-first and deterministic: neighbours are visited in id order, so two calls on the same store
   * produce the same list. Depth is capped and the cap is reported rather than silently applied, because a
   * caller that asked for nine hops and received six needs to know which it got.
   *
   * An unresolved indirect call is ABSENT from the result. That is the honest shape for a static walk, and
   * the tool description says so: a missing link is not evidence that no link exists.
   */
  related(
    id: string,
    options: { direction?: "out" | "in" | "both"; depth?: number; kinds?: EdgeKind[] } = {},
  ): {
    start: string;
    depth: number;
    truncated: boolean;
    nodes: { id: string; content: string; hops: number; via: EdgeKind; from: string }[];
    edges: { from: string; to: string; kind: EdgeKind; weight: number }[];
  } {
    this.refresh();
    const direction = options.direction ?? "out";
    const requested = options.depth ?? 2;
    const depth = Math.min(6, Math.max(1, Math.trunc(requested)));
    const kinds = options.kinds && options.kinds.length > 0 ? new Set(options.kinds) : null;

    const nodes: { id: string; content: string; hops: number; via: EdgeKind; from: string }[] = [];
    const edges: { from: string; to: string; kind: EdgeKind; weight: number }[] = [];
    const seen = new Set<string>([id]);
    let truncated = depth < requested;

    let frontier = [id];
    for (let hop = 1; hop <= depth; hop++) {
      const next: string[] = [];
      for (const current of frontier) {
        const candidates = [
          ...(direction === "out" || direction === "both" ? this.indexed.outEdges.get(current) ?? [] : []),
          ...(direction === "in" || direction === "both" ? this.indexed.inEdges.get(current) ?? [] : []),
        ].filter((edge) => kinds === null || kinds.has(edge.kind));

        // Sorted by the OTHER endpoint then kind, so the walk is reproducible regardless of row order.
        candidates.sort((a, b) => {
          const aOther = a.from_id === current ? a.to_id : a.from_id;
          const bOther = b.from_id === current ? b.to_id : b.from_id;
          const delta = aOther.localeCompare(bOther);
          return delta !== 0 ? delta : a.kind.localeCompare(b.kind);
        });

        for (const edge of candidates) {
          const other = edge.from_id === current ? edge.to_id : edge.from_id;
          edges.push({ from: edge.from_id, to: edge.to_id, kind: edge.kind, weight: edge.weight });
          if (seen.has(other)) continue;
          seen.add(other);
          const node = this.indexed.nodes.get(other);
          if (!node) continue;
          nodes.push({ id: other, content: node.content, hops: hop, via: edge.kind, from: current });
          next.push(other);
        }
      }
      frontier = next;
      if (frontier.length === 0) break;
    }

    // A walk that hit the depth cap with a live frontier is truncated, and saying so is the difference
    // between "there is nothing further" and "I stopped looking".
    if (frontier.length > 0) truncated = true;

    return { start: id, depth, truncated, nodes, edges };
  }

  stats() {
    return this.store.stats();
  }

  searchWorkerProfile(mode: unknown) {
    if (this.store.db.memory) return;
    // Only forced sparse/graph modes bypass an active encoder. The worker uses
    // a read-only connection and never starts a second model or embedding cache.
    if (this.neural && mode !== "lexical" && mode !== "graph") return;
    return {
      id: this.workerProfileId ??= randomUUID(), path: this.store.db.name, config: this.config,
      fieldKey: this.store.encryptionKeyForLedger, fileKey: this.store.wholeFileKey,
      persistGraph: this.graphSnapshot !== undefined, lowMemory: this.lowMemory,
    };
  }

  graphCacheStatus() {
    const corpus = this.indexed;
    return { status: this.graphSnapshot?.status ?? (this.lowMemory ? "memory-only" : "disabled"), nodes: corpus.nodes.size, edges: corpus.edges.length };
  }

  /**
   * Evaluate a retention policy against the live store, WITHOUT changing anything (module 18).
   *
   * WHY THIS RETURNS A PLAN RATHER THAN APPLYING ONE. A retention feature is the only part of this system that
   * would delete data on its own schedule, and the question an operator needs answered first is "what WOULD this
   * remove". A method that evaluated and applied in one call could not answer that without doing it.
   *
   * `applyRetention` is deliberately not implemented yet, and the reason is not laziness: applying an `erase`
   * decision needs the same confirmation semantics as `op=erase`, and getting that wrong would make an automated
   * rule able to destroy history a human never approved. Until that path exists, this reports.
   */
  /**
   * Archive a fact, or restore it with `archived: false`.
   *
   * ARCHIVING IS THE MECHANISM `planRetention` ONLY RECOMMENDED. The retention report could say `archive` and nothing happened,
   * because there was no column, no method, and the corpus read every row. Now the corpus excludes archived rows, so an archived
   * fact stops being a candidate for every query while remaining readable through `getNode`, `history` and export.
   *
   * THE OPEN-VALIDITY REFUSAL WAS HERE AND WAS WRONG, and the way it was wrong is worth recording. `retention.ts` says a policy
   * must never archive a fact whose validity is still open, and that is correct FOR A POLICY: an automatic rule able to hide a
   * currently-true fact is how a system starts answering questions wrongly without deleting anything. But `evaluateRetention`
   * already enforces it internally, so a policy can never propose such an archive in the first place.
   *
   * Duplicating the rule here made the method useless: an expired fact is already absent from the ranking (the temporal filter
   * removes it), so archiving one had no observable effect, and archiving a live fact -- the only case with any effect -- was
   * refused. Measured: archive(["live"]) returned `archived: 0, skipped: ["validity is still open"]` and the ranking did not
   * change. A feature that can only act where nothing changes is not a feature.
   *
   * So the semantics are now: archiving is a MANUAL act with a reason the caller supplies, and the caller is the authority on
   * whether a still-true fact should stop appearing in every search. That is exactly the "it is still true, I just do not want
   * it in every answer" case, which nothing else in this engine can express.
   *
   * THE GUARDRAIL REFUSAL STAYS. Hiding a safety rule from retrieval would disable it, and a caller reaching for this method
   * directly must not be able to do what the policy layer is forbidden from proposing. That asymmetry is deliberate: the engine
   * may let a human make a judgement call about their own facts, and may never let anyone quietly disable a rule.
   */
  archive(
    ids: string[],
    options: { archived?: boolean; at?: number } = {},
  ): { archived: number; restored: number; skipped: { id: string; reason: string }[] } {
    const archived = options.archived !== false;
    const at = new Date(options.at ?? this.fixedNow ?? Date.now()).toISOString();
    const skipped: { id: string; reason: string }[] = [];
    let changed = 0;
    let restored = 0;

    this.store.db.transaction(() => {
      for (const id of ids) {
        const row = this.store.getNode(id) as unknown as NodeRow | undefined;
        if (row === undefined) {
          skipped.push({ id, reason: "no such fact" });
          continue;
        }
        if (archived) {
          // Checked before anything else. `is_guardrail` rather than the stored `memory_type`, because a row can carry an empty
          // or stale type while the flag is authoritative -- the same ordering `typeOf` uses in the engine.
          if (Number(row.is_guardrail) === 1) {
            skipped.push({ id, reason: "a guardrail is never archived; hiding it from retrieval would disable it" });
            continue;
          }
          if (row.archived_at !== null && row.archived_at !== undefined) {
            skipped.push({ id, reason: "already archived" });
            continue;
          }
          this.store.setArchived(id, at);
          changed++;
        } else {
          if (row.archived_at === null || row.archived_at === undefined) {
            skipped.push({ id, reason: "not archived" });
            continue;
          }
          this.store.setArchived(id, null);
          restored++;
        }
      }
    })();

    // Only when something moved: touching it unconditionally would rebuild the index for a no-op call.
    if (changed > 0 || restored > 0) this.corpusDirty = true;
    return { archived: changed, restored, skipped };
  }

  planRetention(policy: RetentionPolicy, options: { now?: number } = {}) {
    return evaluateRetention(
      this.allNodesAsNodes(),
      policy,
      options.now ?? this.fixedNow ?? Date.now(),
    );
  }

  /**
   * Build a portable export of the whole store (module 18: portability).
   *
   * Read both tables in one snapshot, including archived memories and the relationships still stored for them.
   */
  exportStore(options: { issuedAt?: number } = {}) {
    return this.store.db.transaction(() => {
      // Single-store exports predate Studio. Preserve a pause as an archive
      // marker on each exported row so imports into older stores stay quiet.
      // Encrypted device transfer keeps the independent original states.
      const paused=this.store.pausedSessions();
      return buildExport(
      (this.store.allNodes() as unknown as NodeRow[]).map((row) => ({ ...rowToNode(row),
        archived_at: row.archived_at??(row.is_guardrail?null:paused.get(row.session_id)??null) })),
      this.store.allEdges().map(rowToEdge),
      {
        exportedAt: new Date(options.issuedAt ?? this.fixedNow ?? Date.now()).toISOString(),
        generator: `${EXPORT_FORMAT} v${EXPORT_VERSION}`,
      },
      );
    })();
  }

  /**
   * Import a previously exported document.
   *
   * `onCollision` decides what happens to an id that already exists. `skip` is the default because an import into a
   * populated store is usually a merge, and overwriting a live fact with a stale copy of itself is the failure a
   * merge must not have. `replace` exists for restoring into a wiped store.
   */
  applyReplicaChanges(nodes: readonly ExportedNode[], edges: readonly ExportedEdge[]) {
    if (!nodes.length && !edges.length) return null;
    const result = this.store.db.transaction(() => {
      const commit = this.store.beginCommit("merge synchronized project");
      for (const node of nodes) {
        const before = this.store.getNode(node.id);
        if (!before && this.store.hasAllocatedId(node.id)) throw new Error("A synchronization result would reuse a previously allocated ID.");
        if (node.is_guardrail && node.archived_at) throw new Error("A guardrail cannot be archived.");
        const row = { ...node, is_guardrail: Number(node.is_guardrail), created_commit: before?.created_commit ?? commit.commitId };
        this.store.upsertNode(row, before);
        this.store.setArchived(node.id, node.archived_at ?? null);
        commit.record({
          seq: 0, op: before ? "update" : "insert", target_kind: "node", target_id: node.id,
          before_json: before ? this.ledgerImageBefore(before) : null,
          after_json: this.ledgerImage(row),
        });
      }
      const update = this.store.db.prepare("UPDATE memory_edges SET weight = ?, coactivation_count = ? WHERE id = ?");
      for (const edge of edges) {
        const insertion = this.store.recordEdgeInsert(commit, {
          from_id: edge.from, to_id: edge.to, kind: edge.kind, weight: edge.weight, coactivation_count: edge.coactivation_count,
        });
        if (insertion.created) continue;
        const before = this.store.getEdge(insertion.id)!;
        update.run(edge.weight, edge.coactivation_count, insertion.id);
        commit.record({
          seq: 0, op: "update", target_kind: "edge", target_id: String(insertion.id),
          before_json: JSON.stringify(before),
          after_json: JSON.stringify(this.store.getEdge(insertion.id)),
        });
      }
      const rebuilt = this.redirects.rebuild();
      if (rebuilt.cycles.length) throw new Error("The merged replacements form a cycle. Resolve their source memories before merging.");
      return { id: commit.commitId, hash: commit.hash };
    }).immediate();
    this.refresh(this.fixedNow);
    return result;
  }

  importStore(
    document: ReturnType<typeof parseExport>,
    options: { onCollision?: "skip" | "replace"; now?: number } = {},
  ): { inserted: number; skipped: number; edges: number } {
    const onCollision = options.onCollision ?? "skip";
    const now = options.now ?? this.fixedNow ?? Date.now();

    return this.store.db.transaction(() => {
      let inserted = 0;
      let skipped = 0;
      const blocked = readErasedIds(this.store.db);

      for (const node of document.nodes) {
        // The external parser rejects this combination. Keep the invariant
        // even for typed callers that construct an export directly.
        if (node.is_guardrail && node.archived_at) throw new Error("A guardrail cannot be archived.");
        const existing = this.store.getNode(node.id);
        // A rollback reserves the original ID just like the ordinary write and
        // synchronization paths. Even explicit replace may not resurrect it.
        if (blocked.has(node.id) || (!existing && this.store.hasAllocatedId(node.id))) {
          blocked.add(node.id);
          skipped++;
          continue;
        }
        if (existing !== undefined) {
          if (onCollision === "skip") {
            skipped++;
            continue;
          }
          // `replace` deletes first so the write is a true replacement, not a merge that keeps the old
          // `recorded_at` where the imported one disagrees.
          this.store.deleteNode(node.id);
        }

        // THE ROW SHAPE IS NOT THE EXPORT SHAPE. `is_guardrail` is a BOOLEAN in the domain type and an INTEGER in
        // the column, and SQLite bindings accept only numbers, strings, bigints, buffers and null -- so passing the
        // boolean through throws "can only bind numbers, strings, bigints, buffers, and null". Measured, not
        // guessed: the first version of this loop did exactly that and failed on the first import.
        //
        // `created_commit` has no counterpart in the export because commit ids are local to a database. 0 is the
        // honest value: the imported row was not created by any commit in THIS database, and inventing one would
        // make a rollback try to undo a write it never performed.
        this.store.upsertNode({
          id: node.id,
          content: node.content,
          valid_from: node.valid_from,
          valid_to: node.valid_to,
          recorded_at: node.recorded_at,
          invalidated_at: node.invalidated_at,
          source_authority: node.source_authority,
          alpha: node.alpha,
          validation_count: node.validation_count,
          last_activated_at: node.last_activated_at,
          is_guardrail: node.is_guardrail ? 1 : 0,
          session_id: node.session_id,
          topic: node.topic,
          memory_type: node.memory_type,
          created_commit: 0,
        });
        if (node.archived_at) this.store.setArchived(node.id, node.archived_at);
        inserted++;
      }

      let edges = 0;
      for (const edge of document.edges) {
        if (blocked.has(edge.from) || blocked.has(edge.to)) continue;
        // Edges are keyed on (from, to, kind) by the store, so a re-import of the same document is idempotent
        // without a separate check here.
        // Portability imports must not bypass the same replacement-cycle
        // guard or leave a graph edge without its derived redirect.
        if (edge.kind === "REPLACED_BY") {
          const cycle = this.redirects.findCycle(edge.from, edge.to);
          if (cycle) throw new Error("Imported replacements form a cycle; no changes were applied.");
        }
        this.store.upsertEdge({
          from_id: edge.from,
          to_id: edge.to,
          kind: edge.kind as MemoryEdge["kind"],
          weight: edge.weight,
          coactivation_count: edge.coactivation_count,
        });
        if (edge.kind === "REPLACED_BY") {
          const target = this.store.getNode(edge.to)!;
          const redirect = this.redirects.add({
            from_id: edge.from, to_id: edge.to,
            effective_at: String(target.valid_from),
            recorded_at: String(target.recorded_at || target.valid_from),
          });
          if (redirect.cycle) throw new Error("Imported replacements form a cycle; no changes were applied.");
        }
        edges++;
      }
      this.refresh(now);
      return { inserted, skipped, edges };
    }).immediate();
  }
}
