/**
 * Where does buildSeedVector's 66.8% actually go: the hash, the probe, or the arithmetic?
 *
 * THE NUMBERS BEING EXPLAINED. A query-scoped profile at 1M facts puts buildSeedVector at 31,161 ms of 46,617 sampled, over 400
 * queries: ~78 ms per query. It walks 43 query terms against 32,667 candidates = ~1.4M `Map<string, number>.get` calls. That is
 * ~55 ns per probe, which for a hash lookup on a short string is slow enough that the cause is worth identifying instead of
 * guessed at.
 *
 * The three candidates:
 *   A. string hashing      V8 must hash the key every call (unless cached on the string object)
 *   B. the probe itself    bucket walk + key comparison
 *   C. Map overhead        iterator/entry indirection versus a plain object or a typed-array layout
 *
 * This measures them in isolation on the SHAPES the code actually uses: 100-term node vectors keyed by terms like `w:billing`
 * and `c: th`, probed by a 43-term query in the same order the implementation uses.
 *
 * It does NOT change anything. Its job is to say whether a faster layout is worth building, or whether the cost is irreducible
 * short of a different algorithm.
 */

const NODE_TERMS = 100;
const QUERY_TERMS = 43;
const CANDIDATES = 32_667;

// Terms shaped like the real ones: word, bigram and character-trigram keys.
function termAt(i: number): string {
  const kind = i % 3;
  if (kind === 0) return `w:term${i}`;
  if (kind === 1) return `b:term${i}_term${(i * 7) % 997}`;
  return `c:${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + ((i * 3) % 26))}${String.fromCharCode(97 + ((i * 5) % 26))}`;
}

const queryTerms: [string, number][] = Array.from({ length: QUERY_TERMS }, (_, i) => [termAt(i), Math.random()]);

// Nodes share most of their vocabulary with the query universe but not all, which is the real situation.
const nodeMaps: Map<string, number>[] = [];
for (let n = 0; n < CANDIDATES; n++) {
  const m = new Map<string, number>();
  for (let t = 0; t < NODE_TERMS; t++) m.set(termAt((n + t * 13) % 400), Math.random());
  nodeMaps.push(m);
}

// The same corpus as a single flat structure: one Map per node is what the code uses, this is the comparison.
const flatKeys: Int32Array[] = nodeMaps.map((m) => {
  const keys = new Int32Array(m.size);
  let i = 0;
  for (const k of m.keys()) keys[i++] = k.length * 1_000_003 + k.charCodeAt(0) * 7919 + k.charCodeAt(k.length - 1);
  return keys;
});

function timeIt(label: string, fn: () => number, runs = 3): number {
  for (let i = 0; i < 1; i++) fn();
  const started = performance.now();
  for (let i = 0; i < runs; i++) fn();
  const ms = (performance.now() - started) / runs;
  console.log(`  ${label.padEnd(58)} ${ms.toFixed(2)} ms`);
  return ms;
}

console.log(`\nshapes: ${CANDIDATES} candidates x ${QUERY_TERMS} probe, ${NODE_TERMS}-term nodes`);

// The implementation's current inner loop.
const baseline = timeIt("A. current: Map.get per (candidate, term)", () => {
  let acc = 0;
  for (const m of nodeMaps) {
    for (let i = 0; i < QUERY_TERMS; i++) {
      const v = m.get(queryTerms[i]![0]);
      if (v !== undefined) acc += queryTerms[i]![1] * v;
    }
  }
  return acc;
});

// How much of that is the LOOP, with no lookup at all? This is the floor any layout must also pay.
const loopOnly = timeIt("B. loop only, no lookup (arithmetic floor)", () => {
  let acc = 0;
  for (const m of nodeMaps) {
    for (let i = 0; i < QUERY_TERMS; i++) acc += m.size * queryTerms[i]![1];
  }
  return acc;
});

// Hashing in isolation: same number of string hash computations, results discarded.
const hashOnly = timeIt("C. hash the keys, no probe", () => {
  let acc = 0;
  for (const m of nodeMaps) {
    for (let i = 0; i < QUERY_TERMS; i++) acc += queryTerms[i]![0].length;
  }
  return acc;
});

// Precomputed integer keys: the probe becomes an Int32Array scan, no string hashing at all.
const intKeys = nodeMaps.map((m) => {
  const arr = new Int32Array(m.size * 2);
  let i = 0;
  for (const [k, v] of m) {
    arr[i++] = k.length * 1_000_003 + k.charCodeAt(0) * 7919 + k.charCodeAt(k.length - 1);
    arr[i++] = v;
  }
  return arr;
});
const queryInts = queryTerms.map(([k, v]) => [k.length * 1_000_003 + k.charCodeAt(0) * 7919 + k.charCodeAt(k.length - 1), v] as [number, number]);

const intLayout = timeIt("D. precomputed int keys, linear scan", () => {
  let acc = 0;
  for (const arr of intKeys) {
    const len = arr.length;
    for (let i = 0; i < QUERY_TERMS; i++) {
      const key = queryInts[i]![0];
      for (let j = 0; j < len; j += 2) if (arr[j] === key) { acc += queryInts[i]![1] * arr[j + 1]!; break; }
    }
  }
  return acc;
});

// One shared Map with per-node offset ranges: still one hash per probe, but one object instead of 32k.
const offset = 0;
void offset;
const shared = new Map<string, number>();
for (let n = 0; n < 200; n++) {
  for (let t = 0; t < NODE_TERMS; t++) {
    const key = `${n}|${termAt((n + t * 13) % 400)}`;
    if (!shared.has(key)) shared.set(key, Math.random());
  }
}
const sharedProbe = timeIt("E. one shared Map, composite keys (200 nodes)", () => {
  let acc = 0;
  for (let n = 0; n < 200; n++) {
    for (let i = 0; i < QUERY_TERMS; i++) {
      const v = shared.get(`${n}|${queryTerms[i]![0]}`);
      if (v !== undefined) acc += queryTerms[i]![1] * v;
    }
  }
  return acc;
});

console.log(`\n  lookup cost                          ${(baseline - loopOnly).toFixed(2)} ms of ${baseline.toFixed(2)} ms`);
console.log(`  share of buildSeedVector in the loop ${(((baseline - loopOnly) / baseline) * 100).toFixed(1)}%`);
console.log(`  per-probe cost                       ${(((baseline - loopOnly) * 1e6) / (CANDIDATES * QUERY_TERMS)).toFixed(1)} ns`);
console.log(`\n  int-key linear scan vs Map           ${(baseline / intLayout).toFixed(2)}x`);
console.log(`  composite-key shared Map (200 nodes) ${sharedProbe.toFixed(2)} ms -- not comparable in scale, shown for shape only`);
void hashOnly;
void flatKeys;
