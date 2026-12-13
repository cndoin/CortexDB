import { buildTermCounts, IdfTable, weigh, type WeightedVector } from "./text.js";

type Document = { id: string; content: string };
type Entry = { norm: number; content: string; counts: Map<string, number> | PackedCounts };
type Vocabulary = { ids: Map<string, number>; terms: (string | undefined)[]; vacant: number[] };

function copyVocabulary(source: Vocabulary): Vocabulary {
  return { ids: new Map(source.ids), terms: [...source.terms], vacant: [...source.vacant] };
}

function* entryKeys({ counts }: Entry, vocabulary?: Vocabulary): IterableIterator<string> {
  if (!(counts instanceof PackedCounts)) {
    yield* counts.keys();
    return;
  }
  for (const id of counts.ids) yield vocabulary!.terms[id]!;
}

class PackedCounts {
  readonly ids: Uint32Array;
  readonly values: Float64Array;

  constructor(counts: Map<string, number>, vocabulary: Vocabulary) {
    const data = new ArrayBuffer(counts.size * 12);
    this.values = new Float64Array(data, 0, counts.size);
    this.ids = new Uint32Array(data, counts.size * 8, counts.size);
    let index = 0;
    for (const [term, value] of counts) {
      let id = vocabulary.ids.get(term);
      if (id === undefined) {
        id = vocabulary.vacant.pop() ?? vocabulary.terms.length;
        vocabulary.ids.set(term, id);
        vocabulary.terms[id] = term;
      }
      this.ids[index] = id;
      this.values[index++] = value;
    }
  }
}

// Cache weighted vectors on demand. The raw frequencies live across revisions,
// while each weighted cache belongs to a single IDF table.
const MAX_CACHED_VECTORS = 8192;

export class LexicalIndex {
  readonly idf: IdfTable;
  private postings: Map<string, string[]> | undefined;
  private seedOnly: { maxFrequency: number; postings: Map<string, string[]> } | undefined;
  private readonly weighted = new Map<string, WeightedVector>();
  private queryRanks?: { slots: Int32Array; active: number[] };
  private packedIdf: Float64Array | undefined;

  private constructor(
    private readonly documents: Map<string, Entry>,
    private readonly frequencies: Map<string, number>,
    private readonly cacheLimit: number,
    private readonly vocabulary?: Vocabulary,
  ) {
    this.idf = IdfTable.fromFrequencies(frequencies, documents.size);
  }

  static build(
    nodes: Iterable<Document>, prior?: LexicalIndex, cacheLimit = MAX_CACHED_VECTORS, packed = false,
  ): LexicalIndex {
    const before = packed === Boolean(prior?.vocabulary) ? prior : undefined;
    let vocabulary = before?.vocabulary;
    const documents = new Map<string, Entry>();
    const removed = new Set(before?.documents.keys());
    const replacements = new Map<string, Entry>();
    for (const { id, content } of nodes) {
      const old = before?.documents.get(id);
      if (old?.content === content) {
        removed.delete(id);
        // Counts are immutable across revisions. Norms depend on this snapshot's IDF.
        documents.set(id, { content, counts: old.counts, norm: NaN });
      } else {
        const { counts } = buildTermCounts(content);
        if (packed) {
          if (!vocabulary) vocabulary = { ids: new Map(), terms: [], vacant: [] };
          else if (vocabulary === before?.vocabulary &&
                   [...counts.keys()].some((term) => !vocabulary!.ids.has(term))) {
            vocabulary = copyVocabulary(vocabulary);
          }
        }
        const entry = { content, norm: NaN, counts: vocabulary ? new PackedCounts(counts, vocabulary) : counts };
        documents.set(id, entry);
        replacements.set(id, entry);
      }
    }
    // Reuse the complete lexical index when only activity, graph edges or time changed.
    if (before && before.cacheLimit === cacheLimit && removed.size === 0 && replacements.size === 0) return before;

    const frequencies = new Map(before?.frequencies);
    const removedTerms = new Set<string>();
    const affected = new Map<string, { removed: Set<string>; added: string[] }>();
    const delta = (term: string) => {
      const existing = affected.get(term);
      if (existing) return existing;
      const next = { removed: new Set<string>(), added: [] as string[] };
      affected.set(term, next);
      return next;
    };
    for (const id of removed) {
      for (const term of entryKeys(before!.documents.get(id)!, before?.vocabulary)) {
        const count = frequencies.get(term)! - 1;
        if (count === 0) {
          frequencies.delete(term);
          if (vocabulary) removedTerms.add(term);
        } else frequencies.set(term, count);
        if (before?.postings) delta(term).removed.add(id);
      }
    }
    for (const [id, entry] of replacements) {
      for (const term of entryKeys(entry, vocabulary)) {
        frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
        removedTerms.delete(term);
        if (before?.postings) delta(term).added.push(id);
      }
    }
    if (vocabulary && removedTerms.size) {
      if (vocabulary === before?.vocabulary) vocabulary = copyVocabulary(vocabulary);
      for (const term of removedTerms) {
        const id = vocabulary.ids.get(term)!;
        vocabulary.ids.delete(term);
        vocabulary.terms[id] = undefined;
        vocabulary.vacant.push(id);
      }
    }
    const next = new LexicalIndex(documents, frequencies, cacheLimit,
      vocabulary ?? (packed ? { ids: new Map(), terms: [], vacant: [] } : undefined));

    if (before?.postings) {
      // Preserve the source order within each posting, including when an ID is inserted
      // in the middle of the database's ordered scan. Readers of the old revision keep
      // their original lists while this revision replaces only affected entries.
      const order = new Map([...documents.keys()].map((id, position) => [id, position]));
      next.postings = new Map(before.postings);
      for (const [term, { removed: gone, added }] of affected) {
        const posting = (before.postings.get(term) ?? []).filter((id) => !gone.has(id)).concat(added);
        posting.sort((a, b) => order.get(a)! - order.get(b)!);
        if (posting.length) next.postings.set(term, posting);
        else next.postings.delete(term);
      }
    }
    return next;
  }

  get(id: string): WeightedVector | undefined {
    const cached = this.weighted.get(id);
    if (cached) return cached;
    const entry = this.documents.get(id);
    if (!entry) return undefined;
    const counts = entry.counts instanceof PackedCounts ? this.entries(entry) : entry.counts;
    const result = weigh({ counts }, this.idf);
    if (this.weighted.size === this.cacheLimit) this.weighted.delete(this.weighted.keys().next().value!);
    this.weighted.set(id, result);
    return result;
  }

  private *entries({ counts }: Entry): IterableIterator<[string, number]> {
    if (!(counts instanceof PackedCounts)) {
      yield* counts;
      return;
    }
    const { terms } = this.vocabulary!;
    for (let i = 0; i < counts.ids.length; i++) yield [terms[counts.ids[i]]!, counts.values[i]];
  }

  /** Score candidates without allocating weighted term maps. */
  scorer(query: WeightedVector): (id: string) => number {
    const terms = [...query.terms].map(([term, weight]) => ({ term, weight, idf: this.idf.idf(term) }));
    const ranks = this.vocabulary ? this.queryRanks ??= {
      slots: new Int32Array(this.vocabulary.terms.length), active: [],
    } : undefined;
    const packedIdf = this.vocabulary
      ? this.packedIdf ??= Float64Array.from(this.vocabulary.terms, (term) => term === undefined ? 0 : this.idf.idf(term))
      : undefined;
    const products = new Float64Array(terms.length);
    const ids = ranks ? terms.map(({ term }) => this.vocabulary!.ids.get(term) ?? -1) : [];
    // A scorer may outlive another query on the same snapshot. Reinstall only
    // the query-sized set of slots when callers alternate between scorers.
    const activate = () => {
      for (const id of ranks!.active) if (id >= 0) ranks!.slots[id] = 0;
      for (let i = 0; i < ids.length; i++) if (ids[i] >= 0) ranks!.slots[ids[i]] = i + 1;
      ranks!.active = ids;
    };
    return (id) => {
      const entry = this.documents.get(id);
      if (!entry || !query.norm) return 0;
      let dot = 0;
      const { counts } = entry;
      if (counts instanceof PackedCounts) {
        if (ranks!.active !== ids) activate();
        const slots = ranks!.slots;
        products.fill(0);
        for (let i = 0; i < counts.ids.length; i++) {
          const index = slots[counts.ids[i]] - 1;
          if (index < 0) continue;
          const { weight, idf } = terms[index];
          products[index] = weight * (counts.values[i] * idf);
        }
        // Accumulate in the query's original order, including for the packed index.
        for (let i = 0; i < products.length; i++) dot += products[i];
      } else {
        for (const { term, weight, idf } of terms) {
          const count = counts.get(term);
          if (count !== undefined) dot += weight * (count * idf);
        }
      }
      if (dot <= 0) return 0;
      let norm = entry.norm;
      if (Number.isNaN(norm)) {
        let squared = 0;
        if (counts instanceof PackedCounts) {
          for (let i = 0; i < counts.ids.length; i++) {
            const value = counts.values[i] * packedIdf![counts.ids[i]];
            squared += value * value;
          }
        } else {
          for (const [term, count] of counts) {
            const value = count * this.idf.idf(term);
            squared += value * value;
          }
        }
        norm = Math.sqrt(squared);
        entry.norm = norm;
      }
      return norm ? Math.max(0, Math.min(1, dot / (query.norm * norm))) : 0;
    };
  }

  termPostings(): Map<string, string[]> {
    if (this.postings) return this.postings;
    this.seedOnly = undefined;
    return this.postings = this.collectPostings(Infinity);
  }

  seedPostings(maxFrequency: number): Map<string, string[]> {
    if (this.postings || !this.vocabulary) return this.termPostings();
    if (this.seedOnly?.maxFrequency !== maxFrequency) {
      this.seedOnly = { maxFrequency, postings: this.collectPostings(maxFrequency) };
    }
    return this.seedOnly.postings;
  }

  private collectPostings(maxFrequency: number): Map<string, string[]> {
    const postings = new Map<string, string[]>();
    for (const [id, entry] of this.documents) {
      for (const term of entryKeys(entry, this.vocabulary)) {
        if (maxFrequency !== Infinity && this.frequencies.get(term)! > maxFrequency) continue;
        const posting = postings.get(term);
        if (posting) posting.push(id);
        else postings.set(term, [id]);
      }
    }
    return postings;
  }
}
