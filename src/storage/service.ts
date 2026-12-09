/**
 * The memory service: the single entry point that the MCP server and the Web Inspector
 * both call.
 *
 * Keeping one service means the two interfaces cannot drift. A rollback triggered from the
 * dashboard and a rollback triggered over MCP run the same code, so there is one place for
 * the behaviour to be wrong.
 */

import { createHash, randomUUID } from "node:crypto";
import { Store } from "../storage/store.js";
import {
  embeddingKey,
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
import {
  compile,
  type CompiledContext,
  type CompilerOptions,
} from "../engine/compiler.js";
import {
  DEFAULT_CONFIG,
  type EdgeKind,
  type MemoryEdge,
  type MemoryNode,
  type RetrievalTrace,
  type SourceAuthority,
  type SynPPRConfig,
} from "../engine/types.js";

export interface ServiceOptions {
  dbPath: string;
  readonly?: boolean;
  config?: Partial<SynPPRConfig>;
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
  /** Ids this fact supersedes. Each gets a REPLACED_BY edge from the old node. */
  replaces?: string[];
  /** Causal links to existing nodes. */
  links?: { to: string; kind: EdgeKind }[];
}

export interface UpsertResult {
  node: MemoryNode;
  superseded: string[];
  edges: number;
  commit: { id: number; hash: string };
}

interface NodeRow {
  id: string;
  content: string;
  valid_from: string;
  invalidated_at: string | null;
  source_authority: string;
  alpha: number;
  validation_count: number;
  last_activated_at: string;
  is_guardrail: number;
  session_id: string;
  topic: string;
  created_commit: number;
}

function rowToNode(row: NodeRow): MemoryNode {
  return {
    id: row.id,
    content: row.content,
    valid_from: row.valid_from,
    invalidated_at: row.invalidated_at,
    source_authority: row.source_authority as SourceAuthority,
    alpha: row.alpha,
    validation_count: row.validation_count,
    last_activated_at: row.last_activated_at,
    is_guardrail: row.is_guardrail === 1,
    session_id: row.session_id,
    topic: row.topic,
    created_commit: row.created_commit,
  };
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

interface CorpusRows {
  nodes: NodeRow[];
  edges: Record<string, unknown>[];
}

interface EmbeddedSnapshot {
  embeddings: Map<string, Float32Array>;
  computed: number;
  cached: number;
}

export class MemoryService {
  readonly store: Store;
  readonly config: SynPPRConfig;
  private corpus: IndexedCorpus | undefined;
  private dataVersion: number | undefined;
  private fixedNow: number | undefined;
  private readonly readCorpusRows: () => CorpusRows;
  private neural?: {
    embedder: Embedder;
    snapshots: WeakMap<IndexedCorpus, Promise<EmbeddedSnapshot>>;
  };

  constructor(options: ServiceOptions) {
    this.store = new Store({ path: options.dbPath, readonly: options.readonly });
    this.config = { ...DEFAULT_CONFIG, now: Date.now(), ...options.config };
    this.fixedNow = options.config?.now;
    this.readCorpusRows = this.store.db.transaction(() => ({
      nodes: this.store.allNodes() as unknown as NodeRow[],
      edges: this.store.allEdges(),
    }));
  }

  close(): void {
    this.store.close();
  }

  /** True when asynchronous queries have an embedding backend. */
  get usesNeuralSeeds(): boolean {
    return this.neural !== undefined;
  }

  async useEmbedder(embedder: Embedder): Promise<{ computed: number; cached: number }> {
    const corpus = this.indexed;
    const snapshot = this.embedSnapshot(corpus, embedder);
    const previous = this.neural;
    const neural = { embedder, snapshots: new WeakMap([[corpus, snapshot]]) };
    this.neural = neural;
    try {
      const { computed, cached } = await snapshot;
      return { computed, cached };
    } catch (error) {
      if (this.neural === neural) this.neural = previous;
      throw error;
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
    const cachedRows = this.store.loadEmbeddings(keys);

    const vectorsByHash = new Map<string, Float32Array>();
    for (const [hash, blob] of cachedRows) {
      if (blob.length === embedder.dimensions * Float32Array.BYTES_PER_ELEMENT) {
        vectorsByHash.set(hash, unpackVector(blob));
      }
    }

    const missing = keys.filter((key) => !vectorsByHash.has(key));
    if (missing.length > 0) {
      const texts = missing.map((key) => unique.get(key)!);
      const vectors = await embedder.embed(texts);
      if (vectors.length !== texts.length || vectors.some((vector) => vector.length !== embedder.dimensions)) {
        throw new Error(`Invalid embedding dimensions from ${embedder.model}`);
      }

      const toPersist: {
        key: string;
        model: string;
        dimensions: number;
        vector: Buffer;
      }[] = [];

      for (let i = 0; i < missing.length; i++) {
        const vector = vectors[i];
        vectorsByHash.set(missing[i], vector);
        toPersist.push({
          key: missing[i],
          model: embedder.model,
          dimensions: vector.length,
          vector: packVector(vector),
        });
      }

      this.store.saveEmbeddings(toPersist);
    }

    const embeddings = new Map<string, Float32Array>();
    for (const [id, hash] of hashesByNode) embeddings.set(id, vectorsByHash.get(hash)!);
    return { embeddings, computed: missing.length, cached: keys.length - missing.length };
  }

  disableEmbedder(): void {
    this.neural = undefined;
  }

  async queryAsync(text: string, options?: { topK?: number; now?: number }): Promise<RetrievalTrace> {
    const neural = this.neural;
    if (!neural) return this.query(text, options);

    // Capture one consistent graph and its content. Awaiting the model cannot mix vectors
    // from an older revision with a graph rebuilt by a concurrent write.
    const corpus = this.indexed;
    const config = {
      ...this.config,
      now: options?.now ?? this.fixedNow ?? Date.now(),
      topK: options?.topK ?? this.config.topK,
    };
    let snapshot = neural.snapshots.get(corpus);
    if (!snapshot) {
      snapshot = this.embedSnapshot(corpus, neural.embedder).catch((error) => {
        neural.snapshots.delete(corpus);
        throw error;
      });
      neural.snapshots.set(corpus, snapshot);
    }

    const { embeddings } = await snapshot;
    const [queryEmbedding] = await neural.embedder.embed([text]);
    if (queryEmbedding?.length !== neural.embedder.dimensions) {
      throw new Error(`Invalid query embedding from ${neural.embedder.model}`);
    }
    return retrieve(
      { ...corpus, embeddings, embeddingModel: neural.embedder.model },
      text,
      { config, queryEmbedding },
    );
  }

  refresh(now?: number): void {
    this.fixedNow = now;
    this.corpus = undefined;
  }

  get indexed(): IndexedCorpus {
    const version = this.store.db.pragma("data_version", { simple: true }) as number;
    if (!this.corpus || version !== this.dataVersion) {
      const { nodes, edges } = this.readCorpusRows();
      this.corpus = indexCorpus(nodes.map(rowToNode), edges.map(rowToEdge));
      this.dataVersion = version;
    }
    return this.corpus;
  }

  // ---------------------------------------------------------------- writes

  upsert(input: UpsertInput): UpsertResult {
    const result = this.store.db.transaction((): UpsertResult => {
      const content = String(input.content ?? "").trim();
      if (!content) throw new Error("content is required");

      const now = new Date().toISOString();
      const source: SourceAuthority =
        input.source === "USER_STATED" ? "USER_STATED" : "AI_INFERRED";
      const requestedId = input.id?.trim() || undefined;
      const requestId = input.request_id;
      let fingerprint: string | undefined;
      if (requestId !== undefined) {
        if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(requestId)) throw new Error("Invalid request_id");
        fingerprint = createHash("sha256").update(JSON.stringify([
          requestedId, content, source, Boolean(input.is_guardrail), input.valid_from,
          String(input.session_id ?? ""), String(input.topic ?? ""), input.replaces ?? [],
          (input.links ?? []).map(({ to, kind }) => [to, kind]),
        ])).digest("hex");
        const previous = this.store.writeRequest(requestId);
        if (previous) {
          if (previous.fingerprint !== fingerprint) throw new Error("request_id already used with different input");
          if (previous.reverted) throw new Error("request_id belongs to a rolled-back write");
          const [recorded] = this.store.commitOps(previous.commit_id);
          if (!recorded?.after_json) throw new Error("Incomplete idempotent write history");
          return {
            ...JSON.parse(previous.result_json) as Pick<UpsertResult, "superseded" | "edges">,
            node: JSON.parse(recorded.after_json) as MemoryNode,
            commit: { id: previous.commit_id, hash: previous.hash },
          };
        }
      }

      const id = requestedId ?? `mem_${randomUUID()}`;
      if (input.replaces?.includes(id)) throw new Error("a memory cannot replace itself");
      const existing = this.store.getNode(id) as NodeRow | undefined;
      if (!existing && this.store.hasAllocatedId(id)) throw new Error(`Memory ID was already allocated: ${id}`);

      const node: MemoryNode = {
        id,
        content,
        valid_from: input.valid_from ?? now,
        invalidated_at: null,
        source_authority: source,
        alpha: source === "USER_STATED" ? 1.0 : 0.6,
        validation_count: existing?.validation_count ?? 0,
        last_activated_at: existing?.last_activated_at ?? now,
        is_guardrail: Boolean(input.is_guardrail),
        session_id: String(input.session_id ?? ""),
        topic: String(input.topic ?? ""),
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
        before_json: existing ? JSON.stringify(existing) : null,
        after_json: JSON.stringify(node),
      });

      this.store.upsertNode({
        ...node,
        is_guardrail: node.is_guardrail ? 1 : 0,
      } as unknown as Record<string, unknown>);

      // Supersede the nodes this one replaces, and redirect their outgoing mass here.
      const superseded: string[] = [];

      for (const oldId of input.replaces ?? []) {
        const old = this.store.getNode(oldId) as NodeRow | undefined;
        if (!old) continue;

        // Do not re-invalidate something already invalidated: that would move its
        // invalidated_at forward and corrupt the bi-temporal history.
        if (old.invalidated_at === null) {
          commit.record({
            seq: 0,
            op: "invalidate",
            target_kind: "node",
            target_id: oldId,
            before_json: JSON.stringify(old),
            after_json: JSON.stringify({ ...old, invalidated_at: now }),
          });
          this.store.invalidateNode(oldId, now);
          superseded.push(oldId);
        }

        // The REPLACED_BY edge is what the energy redirect follows. Its base weight is the
        // largest of the four kinds precisely because it points at current truth.
        this.store.recordEdgeInsert(commit, {
          from_id: oldId,
          to_id: id,
          kind: "REPLACED_BY",
          weight: 2.0,
        });
      }

      let edgeCount = 0;
      for (const link of input.links ?? []) {
        if (!this.store.getNode(link.to)) continue;
        this.store.recordEdgeInsert(commit, { from_id: id, to_id: link.to, kind: link.kind });
        edgeCount++;
      }

      if (requestId !== undefined && fingerprint !== undefined) {
        this.store.saveWriteRequest(requestId, fingerprint, commit.commitId, JSON.stringify({
          superseded, edges: edgeCount,
        }));
      }
      return {
        node,
        superseded,
        edges: edgeCount,
        commit: { id: commit.commitId, hash: commit.hash },
      };
    }).immediate();
    this.corpus = undefined;
    return result;
  }

  recordCausal(from: string, to: string, kind: EdgeKind): { id: number; created: boolean } {
    const result = this.store.db.transaction(() => {
      if (!this.store.getNode(from)) throw new Error(`no node ${from}`);
      if (!this.store.getNode(to)) throw new Error(`no node ${to}`);

      const commit = this.store.beginCommit(`edge ${from} -[${kind}]-> ${to}`);
      return this.store.recordEdgeInsert(commit, { from_id: from, to_id: to, kind });
    }).immediate();
    this.corpus = undefined;
    return result;
  }

  /**
   * Reinforce after VERIFIED success.
   *
   * The caller is responsible for verifying success. This method cannot distinguish a
   * genuinely successful task from the model's claim that it succeeded, which is why the
   * MCP tool description says so explicitly rather than implying the engine knows.
   */
  reinforceNodes(ids: string[]): { nodes: number; edges: number; commit: { id: number; hash: string } } {
    const result = this.store.db.transaction(() => {
      const commit = this.store.beginCommit(`reinforce ${ids.length} node(s)`);

      const before = new Map<string, NodeRow>();
      for (const id of ids) {
        const row = this.store.getNode(id) as NodeRow | undefined;
        if (row) before.set(id, row);
      }

      const edgeBefore = new Map<number, Record<string, unknown>>();
      for (const row of this.store.allEdges()) {
        edgeBefore.set(Number(row.id), row);
      }

      const result = reinforce(this.indexed, ids, { ...this.config, now: this.fixedNow ?? Date.now() });

      for (const node of result.nodes) {
        const previous = before.get(node.id);
        if (!previous) continue;

        commit.record({
          seq: 0,
          op: "update",
          target_kind: "node",
          target_id: node.id,
          before_json: JSON.stringify(previous),
          after_json: JSON.stringify(node),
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
          before_json: JSON.stringify(previous),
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
        nodes: result.nodes.length,
        edges: result.edges.length,
        commit: { id: commit.commitId, hash: commit.hash },
      };
    }).immediate();
    this.corpus = undefined;
    return result;
  }

  /**
   * Bulk load, for seeding a corpus.
   *
   * `upsert()` rebuilds the whole index on every call, which is correct for interactive
   * use (one write, then query) and quadratic when loading thousands of rows: the IDF
   * table is rebuilt from every document on each insert. Measured at 56 seconds for ~800
   * facts before this existed. This method writes every row inside ONE commit and indexes
   * once at the end.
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
    }[]
  ): number {
    this.store.db.transaction(() => {
      const commit = this.store.beginCommit(`bulk load ${rows.length} memories`);
      const now = new Date().toISOString();
      for (const row of rows) {
        const before = this.store.getNode(row.id);
        if (!before && this.store.hasAllocatedId(row.id)) {
          throw new Error(`Memory ID was already allocated: ${row.id}`);
        }
        const source = row.source === "USER_STATED" ? "USER_STATED" : "AI_INFERRED";
        const at = row.valid_from ?? now;
        const after = {
          id: row.id,
          content: row.content,
          valid_from: at,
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
          before_json: before ? JSON.stringify(before) : null,
          after_json: JSON.stringify(after),
        });
      }
    }).immediate();

    this.corpus = undefined;
    return rows.length;
  }

  /** Invalidate many nodes at one instant, in a single commit. */
  bulkInvalidate(entries: { id: string; at: string }[]): number {
    this.store.db.transaction(() => {
      const commit = this.store.beginCommit(`invalidate ${entries.length} memories`);
      for (const entry of entries) {
        const before = this.store.getNode(entry.id);
        if (!before || before.invalidated_at !== null) continue;
        this.store.invalidateNode(entry.id, entry.at);
        commit.record({
          seq: 0,
          op: "invalidate",
          target_kind: "node",
          target_id: entry.id,
          before_json: JSON.stringify(before),
          after_json: JSON.stringify({ ...before, invalidated_at: entry.at }),
        });
      }
    }).immediate();

    this.corpus = undefined;
    return entries.length;
  }

  /** Create many edges in one commit. Unknown endpoints are skipped. */
  bulkLink(links: { from: string; to: string; kind: EdgeKind }[]): number {
    const created = this.store.db.transaction(() => {
      const commit = this.store.beginCommit(`link ${links.length} edges`);
      let count = 0;
      for (const link of links) {
        if (!this.store.getNode(link.from) || !this.store.getNode(link.to)) continue;
        const { created } = this.store.recordEdgeInsert(commit, {
          from_id: link.from,
          to_id: link.to,
          kind: link.kind,
        });
        if (created) count++;
      }
      return count;
    }).immediate();

    this.corpus = undefined;
    return created;
  }

  // ---------------------------------------------------------------- reads

  query(text: string, options?: { topK?: number; now?: number }): RetrievalTrace {
    const config: SynPPRConfig = {
      ...this.config,
      now: options?.now ?? this.fixedNow ?? Date.now(),
      topK: options?.topK ?? this.config.topK,
    };

    return retrieve(this.indexed, text, { config });
  }

  compileContext(
    text: string,
    options: CompilerOptions & { now?: number }
  ): CompiledContext & { trace: RetrievalTrace } {
    const trace = this.query(text, {
      topK: Math.max(options.maxTokens, 50),
      now: options.now,
    });
    const compiled = compile(trace.ranked, options);
    return { ...compiled, trace };
  }

  async compileContextAsync(
    text: string,
    options: CompilerOptions & { now?: number }
  ): Promise<CompiledContext & { trace: RetrievalTrace }> {
    const trace = await this.queryAsync(text, {
      topK: Math.max(options.maxTokens, 50),
      now: options.now,
    });
    return { ...compile(trace.ranked, options), trace };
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

  timeline(): { id: string; content: string; valid_from: string; invalidated_at: string | null; topic: string; is_guardrail: boolean; activity: number }[] {
    return (this.store.allNodes() as unknown as NodeRow[])
      .map(rowToNode)
      .map((node) => ({
        id: node.id,
        content: node.content,
        valid_from: node.valid_from,
        invalidated_at: node.invalidated_at,
        topic: node.topic,
        is_guardrail: node.is_guardrail,
        activity: activityWeight(node, { ...this.config, now: this.fixedNow ?? Date.now() }),
      }))
      .sort((a, b) => Date.parse(b.valid_from) - Date.parse(a.valid_from));
  }

  log(limit = 50) {
    return this.store.log(limit);
  }

  diff(commitId: number) {
    const ops = this.store.commitOps(commitId);
    const commit = this.store
      .db.prepare("SELECT * FROM memory_commits WHERE id = ?")
      .get(commitId) as Record<string, unknown> | undefined;

    return {
      commit,
      changes: ops.map((op) => {
        const before = op.before_json ? JSON.parse(op.before_json) : null;
        const after = op.after_json ? JSON.parse(op.after_json) : null;

        let summary = `${op.op} ${op.target_kind} ${op.target_id}`;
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
    this.corpus = undefined;
    return result;
  }

  stats() {
    return this.store.stats();
  }
}
