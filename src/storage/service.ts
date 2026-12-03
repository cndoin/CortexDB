/**
 * The memory service: the single entry point that the MCP server and the Web Inspector
 * both call.
 *
 * Keeping one service means the two interfaces cannot drift. A rollback triggered from the
 * dashboard and a rollback triggered over MCP run the same code, so there is one place for
 * the behaviour to be wrong.
 */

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
  buildTransitions,
  traceIterations,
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
  config?: Partial<SynPPRConfig>;
}

export interface UpsertInput {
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

/** Monotonic, sortable, human-readable ids. Deliberately not random. */
function makeId(sequence: number): string {
  return `mem_${sequence.toString().padStart(6, "0")}`;
}

export class MemoryService {
  readonly store: Store;
  readonly config: SynPPRConfig;
  private corpus: IndexedCorpus;
  /**
   * Neural embedder, when one has been attached.
   *
   * OPTIONAL, AND THAT IS A REAL LIMIT RATHER THAN A CONVENIENCE. Embedding every stored
   * fact takes seconds and needs a 22MB model, so the service starts without one and the
   * caller attaches it with `useEmbedder()`. Until then queries use the sparse seed path.
   *
   * The benchmark found this gap by measuring it: on the guardrail queries, going through
   * this service scored 60.0% while the same engine driven directly with embeddings scored
   * 65.0%. The production path was strictly worse than the benchmarked one, which is the
   * kind of difference that makes a published number untrue for real users.
   */
  private embedder: Embedder | null = null;
  private embeddings: Map<string, Float32Array> | undefined;
  private embeddingModel: string | null = null;

  constructor(options: ServiceOptions) {
    this.store = new Store({ path: options.dbPath });
    this.config = { ...DEFAULT_CONFIG, ...(options.config ?? {}), now: Date.now() };
    this.corpus = this.buildCorpus();
  }

  close(): void {
    this.store.close();
  }

  /** True when queries in this service use neural seed vectors. */
  get usesNeuralSeeds(): boolean {
    return this.embeddings !== undefined;
  }

  /**
   * Attach an embedder and embed every stored fact.
   *
   * Vectors go through the same SQLite cache the benchmark uses, keyed on content, so a
   * second call with an unchanged corpus does no work. Returns the cache statistics so a
   * caller can report them rather than guessing.
   */
  async useEmbedder(embedder: Embedder): Promise<{ computed: number; cached: number }> {
    this.embedder = embedder;

    const nodes = this.store.allNodes() as unknown as NodeRow[];
    const unique = new Map<string, string>();
    for (const row of nodes) {
      unique.set(embeddingKey(embedder.model, row.content), row.content);
    }

    const keys = [...unique.keys()];
    const cachedRows = this.store.loadEmbeddings(keys);

    const vectorsByHash = new Map<string, Float32Array>();
    for (const [hash, blob] of cachedRows) {
      vectorsByHash.set(hash, unpackVector(blob));
    }

    const missing = keys.filter((key) => !vectorsByHash.has(key));
    if (missing.length > 0) {
      const texts = missing.map((key) => unique.get(key)!);
      const vectors = await embedder.embed(texts);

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

    // Re-key to node id, which is what the index uses.
    const byNodeId = new Map<string, Float32Array>();
    for (const row of nodes) {
      const vector = vectorsByHash.get(embeddingKey(embedder.model, row.content));
      if (vector) byNodeId.set(String(row.id), vector);
    }

    this.embeddings = byNodeId;
    this.embeddingModel = embedder.model;
    this.corpus = this.buildCorpus();

    return { computed: missing.length, cached: cachedRows.size };
  }

  /** Drop the neural path and fall back to sparse seeds. */
  disableEmbedder(): void {
    this.embedder = null;
    this.embeddings = undefined;
    this.embeddingModel = null;
    this.corpus = this.buildCorpus();
  }

  /**
   * Query with the neural seed path when an embedder is attached.
   *
   * Separate from `query()` because encoding is asynchronous and the synchronous path is
   * used by the compiler, the inspector and every existing test. Keeping both means nothing
   * that works today changes behaviour.
   */
  async queryAsync(
    text: string,
    options?: { topK?: number; now?: number }
  ): Promise<RetrievalTrace> {
    const queryEmbedding =
      this.embedder && this.embeddings
        ? (await this.embedder.embed([text]))[0]
        : undefined;

    const config = {
      ...this.config,
      now: options?.now ?? this.config.now,
      topK: options?.topK ?? this.config.topK,
    };

    return retrieve(this.corpus, text, { config, queryEmbedding });
  }

  /** Re-read the whole store into memory. Small corpora make this cheaper than caching. */
  private buildCorpus(): IndexedCorpus {
    const nodes = (this.store.allNodes() as unknown as NodeRow[]).map(rowToNode);
    const edges = this.store.allEdges().map(rowToEdge);
    return indexCorpus(nodes, edges, this.embeddings, this.embeddingModel ?? undefined);
  }

  refresh(now?: number): void {
    if (now !== undefined) this.config.now = now;
    else this.config.now = Date.now();
    this.corpus = this.buildCorpus();
  }

  get indexed(): IndexedCorpus {
    return this.corpus;
  }

  // ---------------------------------------------------------------- writes

  upsert(input: UpsertInput): UpsertResult {
    const content = String(input.content ?? "").trim();
    if (!content) throw new Error("content is required");

    const now = new Date().toISOString();
    const source: SourceAuthority =
      input.source === "USER_STATED" ? "USER_STATED" : "AI_INFERRED";

    const sequence =
      (this.store.db.prepare("SELECT COUNT(*) AS n FROM memory_nodes").get() as { n: number })
        .n + 1;

    const id = input.id?.trim() || makeId(sequence);

    const existing = this.store.getNode(id) as NodeRow | undefined;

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
      const edgeId = this.store.upsertEdge({
        from_id: oldId,
        to_id: id,
        kind: "REPLACED_BY",
        weight: 2.0,
      });

      if (!this.store.getEdge(edgeId)) {
        commit.record({
          seq: 0,
          op: "insert",
          target_kind: "edge",
          target_id: String(edgeId),
          before_json: null,
          after_json: null,
        });
      }
    }

    let edgeCount = 0;
    for (const link of input.links ?? []) {
      if (!this.store.getNode(link.to)) continue;
      const before = this.store.db
        .prepare(
          "SELECT id FROM memory_edges WHERE from_id = ? AND to_id = ? AND kind = ?"
        )
        .get(id, link.to, link.kind) as { id: number } | undefined;

      const edgeId = this.store.upsertEdge({
        from_id: id,
        to_id: link.to,
        kind: link.kind,
      });

      if (!before) {
        commit.record({
          seq: 0,
          op: "insert",
          target_kind: "edge",
          target_id: String(edgeId),
          before_json: null,
          after_json: null,
        });
      }
      edgeCount++;
    }

    this.refresh();

    return {
      node,
      superseded,
      edges: edgeCount,
      commit: { id: commit.commitId, hash: commit.hash },
    };
  }

  recordCausal(from: string, to: string, kind: EdgeKind): { id: number; created: boolean } {
    if (!this.store.getNode(from)) throw new Error(`no node ${from}`);
    if (!this.store.getNode(to)) throw new Error(`no node ${to}`);

    const existing = this.store.db
      .prepare("SELECT id FROM memory_edges WHERE from_id = ? AND to_id = ? AND kind = ?")
      .get(from, to, kind) as { id: number } | undefined;

    const commit = this.store.beginCommit(`edge ${from} -[${kind}]-> ${to}`);
    const id = this.store.upsertEdge({ from_id: from, to_id: to, kind });

    if (!existing) {
      commit.record({
        seq: 0,
        op: "insert",
        target_kind: "edge",
        target_id: String(id),
        before_json: null,
        after_json: null,
      });
    }

    this.refresh();
    return { id, created: !existing };
  }

  /**
   * Reinforce after VERIFIED success.
   *
   * The caller is responsible for verifying success. This method cannot distinguish a
   * genuinely successful task from the model's claim that it succeeded, which is why the
   * MCP tool description says so explicitly rather than implying the engine knows.
   */
  reinforceNodes(ids: string[]): { nodes: number; edges: number; commit: { id: number; hash: string } } {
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

    const result = reinforce(this.corpus, ids, this.config);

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

    this.refresh();

    return {
      nodes: result.nodes.length,
      edges: result.edges.length,
      commit: { id: commit.commitId, hash: commit.hash },
    };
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
    const commit = this.store.beginCommit(`bulk load ${rows.length} memories`);
    const insert = this.store.db.prepare(
      `INSERT OR REPLACE INTO memory_nodes
         (id, content, valid_from, invalidated_at, source_authority, alpha,
          validation_count, last_activated_at, is_guardrail, session_id, topic, created_commit)
       VALUES (?, ?, ?, NULL, ?, ?, 0, ?, ?, ?, ?, ?)`
    );
    const clearFts = this.store.db.prepare("DELETE FROM memory_fts WHERE id = ?");
    const fillFts = this.store.db.prepare(
      "INSERT INTO memory_fts (id, content) VALUES (?, ?)"
    );

    const write = this.store.db.transaction(() => {
      for (const row of rows) {
        const source: SourceAuthority =
          row.source === "USER_STATED" ? "USER_STATED" : "AI_INFERRED";
        const at = row.valid_from ?? new Date().toISOString();

        insert.run(
          row.id,
          row.content,
          at,
          source,
          source === "USER_STATED" ? 1.0 : 0.6,
          at,
          row.is_guardrail ? 1 : 0,
          String(row.session_id ?? ""),
          String(row.topic ?? ""),
          commit.commitId
        );

        clearFts.run(row.id);
        fillFts.run(row.id, row.content);
      }
    });

    write();

    commit.record({
      seq: 0,
      op: "insert",
      target_kind: "node",
      target_id: `bulk:${rows.length}`,
      before_json: null,
      after_json: null,
    });

    this.refresh();
    return rows.length;
  }

  /** Invalidate many nodes at one instant, in a single commit. */
  bulkInvalidate(entries: { id: string; at: string }[]): number {
    const commit = this.store.beginCommit(`invalidate ${entries.length} memories`);
    const update = this.store.db.prepare(
      "UPDATE memory_nodes SET invalidated_at = ? WHERE id = ? AND invalidated_at IS NULL"
    );

    const apply = this.store.db.transaction(() => {
      for (const entry of entries) update.run(entry.at, entry.id);
    });
    apply();

    commit.record({
      seq: 0,
      op: "invalidate",
      target_kind: "node",
      target_id: `bulk:${entries.length}`,
      before_json: null,
      after_json: null,
    });

    this.refresh();
    return entries.length;
  }

  /** Create many edges in one commit. Unknown endpoints are skipped, not thrown on. */
  bulkLink(links: { from: string; to: string; kind: EdgeKind }[]): number {
    const commit = this.store.beginCommit(`link ${links.length} edges`);
    let created = 0;

    const apply = this.store.db.transaction(() => {
      for (const link of links) {
        if (!this.store.getNode(link.from) || !this.store.getNode(link.to)) continue;
        const before = this.store.db
          .prepare(
            "SELECT id FROM memory_edges WHERE from_id = ? AND to_id = ? AND kind = ?"
          )
          .get(link.from, link.to, link.kind) as { id: number } | undefined;
        if (before) continue;
        this.store.upsertEdge({ from_id: link.from, to_id: link.to, kind: link.kind });
        created++;
      }
    });
    apply();

    commit.record({
      seq: 0,
      op: "insert",
      target_kind: "edge",
      target_id: `bulk:${created}`,
      before_json: null,
      after_json: null,
    });

    this.refresh();
    return created;
  }

  // ---------------------------------------------------------------- reads

  query(text: string, options?: { topK?: number; now?: number }): RetrievalTrace {
    if (options?.now !== undefined) this.config.now = options.now;

    const config: SynPPRConfig = {
      ...this.config,
      topK: options?.topK ?? this.config.topK,
    };

    return retrieve(this.corpus, text, { config });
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
        activity: activityWeight(node, this.config),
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
    this.refresh();
    return result;
  }

  stats() {
    return this.store.stats();
  }
}
