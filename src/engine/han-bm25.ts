import type { MemoryNode } from "./types.js";

function terms(text: string): string[] {
  const out: string[] = [];
  for (const word of text.toLowerCase().match(/\p{Script=Han}+|[a-z0-9]+/gu) ??
    []) {
    if (/^[a-z0-9]/.test(word)) out.push(word);
    else {
      const chars = Array.from(word);
      for (let i = 0; i < chars.length; i++) {
        out.push(chars[i]);
        if (i) out.push(chars[i - 1] + chars[i]);
      }
    }
  }
  return out;
}

// Each integer holds a 15-bit document ordinal and the term frequency.
const stride = 32768;
type Index = Map<string, number[]>;
const cache = new WeakMap<
  ReadonlyMap<string, MemoryNode>,
  { postings: Index; ids: string[]; lengths: number[]; average: number } | null
>();

// Key by immutable snapshot. Bound additional postings independently of the node count.
function index(nodes: ReadonlyMap<string, MemoryNode>) {
  if (cache.has(nodes)) return cache.get(nodes);
  let length = 0;
  for (const node of nodes.values()) {
    length += node.content.length;
    if (length > 4_000_000 || node.content.length > 262_144) {
      cache.set(nodes, null);
      return null;
    }
  }
  const postings: Index = new Map();
  const ids: string[] = [];
  const lengths: number[] = [];
  let total = 0;
  for (const [id, node] of nodes) {
    const tokens = terms(node.content);
    const ordinal = ids.push(id) - 1;
    lengths.push(tokens.length);
    total += tokens.length;
    const counts = new Map<string, number>();
    for (const term of tokens) counts.set(term, (counts.get(term) ?? 0) + 1);
    for (const [term, tf] of counts) {
      const list = postings.get(term) ?? [];
      list.push(tf * stride + ordinal);
      if (postings.size >= 500_000) {
        cache.set(nodes, null);
        return null;
      }
      postings.set(term, list);
    }
  }
  const result = { postings, ids, lengths, average: total / nodes.size || 1 };
  cache.set(nodes, result);
  return result;
}

export function hanBM25(
  nodes: ReadonlyMap<string, MemoryNode>,
  query: string,
  visible: (id: string) => boolean,
) {
  if (!/\p{Script=Han}{2}/u.test(query) || nodes.size > 20_000) return;
  const data = index(nodes);
  if (!data) return;
  const scores = new Map<string, number>();
  for (const term of new Set(terms(query))) {
    const list = data.postings.get(term);
    if (!list) continue;
    const idf = Math.log((nodes.size + 1) / (list.length + 0.5));
    for (const packed of list) {
      const ordinal = packed % stride;
      const id = data.ids[ordinal];
      const length = data.lengths[ordinal];
      const tf = Math.floor(packed / stride);
      const norm = 1.2 * (0.25 + (0.75 * length) / data.average);
      scores.set(id, (scores.get(id) ?? 0) + (idf * 2.2 * tf) / (tf + norm));
    }
  }
  return Array.from(scores, ([id, score]) => ({ id, score }))
    .filter((hit) => visible(hit.id))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}
