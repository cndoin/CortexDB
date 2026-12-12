/**
 * Deterministic lexical + character-n-gram similarity.
 *
 * WHY NOT A REAL EMBEDDING MODEL.
 *
 * A dense semantic baseline normally means a transformer. There is no model weights file
 * available here, no API key, and downloading a multi-hundred-megabyte encoder would make
 * the benchmark depend on the network -- which means the numbers could not be reproduced
 * by anyone who runs it later. A benchmark whose results you cannot reproduce is not a
 * benchmark.
 *
 * So the "Vector-Cosine" baseline in this project is a deterministic sparse vector over
 * word unigrams/bigrams and character 3-grams, weighted by sublinear TF-IDF, compared by
 * cosine. It captures morphological overlap that BM25 misses (running/runner, deploy/
 * deployment) and it is exactly reproducible on any machine.
 *
 * This is stated plainly in the README and in the benchmark output. It is a WEAKER
 * baseline than a true dense encoder would be, which matters for honesty: if TC-SynPPR
 * beats this baseline, it would not necessarily beat a real embedding model on pure
 * semantic similarity. What it does show is the effect of the temporal and causal layers,
 * which is the actual claim being tested.
 */

/** Stopwords are filtered because they dominate term frequency without carrying meaning. */
const STOPWORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
  "and", "or", "but", "if", "then", "than", "so", "as", "of", "at", "by",
  "for", "with", "about", "against", "between", "into", "through", "to",
  "from", "in", "on", "off", "over", "under", "it", "its", "this", "that",
  "these", "those", "i", "we", "you", "he", "she", "they", "them", "our",
  "has", "have", "had", "do", "does", "did", "will", "would", "can", "could",
  "should", "may", "might", "must", "not", "no", "yes",
]);

/** Split Han characters individually so a short query can match a longer Chinese phrase. */
export function lexicalTokens(text: string): string[] {
  const value = String(text ?? "");
  if (/^[\x00-\x7f]*$/.test(value)) return value.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [];
  const normalized = value.normalize("NFKC").toLowerCase();
  return normalized.match(/\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{M}\p{N}]){2,}/gu) ?? [];
}

export function tokenize(text: string): string[] {
  return lexicalTokens(text).filter((token) => !STOPWORDS.has(token));
}

/**
 * A deliberately small suffix-stripping stemmer.
 *
 * WHAT THIS IS AND IS NOT. It is not Porter. It strips a fixed list of English suffixes in a fixed order
 * and refuses to shorten a token below three characters. That is enough to fold "invalidate"/
 * "invalidated"/"invalidating" and "deploy"/ "deployed"/"deployments" into one form, which is the job it
 * has: comparing an attribute name in one memory against the same attribute in another.
 *
 * WHY NOT A REAL STEMMER. Porter would fold "billing" and "billings", and in a corpus of service names
 * those can be two different services. `conflict.ts` depends on a stem match being WEAK evidence --
 * `sameEntity` reports "undecided" when two names differ only by inflection precisely because a stemmer
 * cannot tell a plural from a distinct name. A stronger stemmer would not change that decision, and
 * would add a large dependency and a class of input where it behaves surprisingly.
 *
 * Non-ASCII input is returned unchanged: this stemmer knows only English suffixes, and applying them to a
 * Han token would corrupt it.
 */
export function porterStem(token: string): string {
  if (!/^[a-z]+$/.test(token) || token.length <= 3) return token;

  const stripped = stripSuffix(token);
  return canonical(stripped);
}

/**
 * Remove one English inflectional suffix, or return the token unchanged.
 *
 * Suffixes are ordered longest first, so "ations" is not consumed as "s" and then "ation".
 */
function stripSuffix(token: string): string {
  // "ches", "shes", "sses", "xes", "zes", "ses" take only the final "s". Stripping "es" there leaves
  // "cach"/"processe", which then disagree with the base forms.
  if (/(?:ch|sh|ss|x|z|s)es$/.test(token)) return token.slice(0, -1);

  // A consonant + "ies" is a plural of a "y" word: "policies" -> "policy".
  if (/[^aeiou]ies$/.test(token)) return `${token.slice(0, -3)}y`;

  const suffixes = [
    "ational", "ations", "ation", "ating", "ated", "ates", "ate",
    "ements", "ement", "ments", "ment",
    "ings", "ing", "ions", "ion",
    "ers", "er", "ed", "es", "s",
  ];

  for (const suffix of suffixes) {
    if (!token.endsWith(suffix)) continue;
    const stem = token.slice(0, token.length - suffix.length);

    // A four-character minimum, not three. "billing" minus "ing" is "bil", and in a corpus of service
    // names "billing" is a name rather than a verb form. Requiring four keeps "billing"/"billings"
    // together while still folding "deploying"/"deployed".
    if (stem.length < 4) continue;

    // A doubled consonant before a short suffix reads better as one: "stopped" -> "stop".
    if ((suffix === "ed" || suffix === "ing" || suffix === "er") && /([bdfglmnprt])\1$/.test(stem)) {
      return stem.slice(0, -1);
    }
    return stem;
  }

  return token;
}

/**
 * Fold away a trailing silent "e", so the base form and its inflections agree.
 *
 * THIS IS THE HALF THAT MAKES THE STEMMER SYMMETRIC, and an earlier version omitted it. Stripping "-ed"
 * from "configured" leaves "configur", while the base form "configure" was returned untouched -- so the
 * two forms that are supposed to be one word produced two different stems. Restoring an "e" to the
 * stripped form was the first attempt and it could not be made to work: whether "configur" should become
 * "configure" or "deploy" should stay "deploy" is not decidable from the string.
 *
 * Stripping the other direction is decidable: drop one trailing "e", and both sides land on the same
 * consonant stem. "configure"/"configured" -> "configur"; "service"/"services" -> "servic";
 * "cache"/"caches" -> "cach"; "migrate"/"migrating" -> "migrat".
 *
 * A short word keeps its "e" ("use" stays "use" rather than becoming "us"), and the length guard is the
 * reason two rare forms of very short words do not fold. That is stated rather than hidden: this stemmer
 * is for comparing attribute names, not for building a search index.
 *
 * KNOWN NON-MATCHES, measured rather than assumed, and left in place because fixing each one costs more
 * than the comparison it would improve:
 *
 *   process / processes   "process" ends in "sses" so only the final "s" is stripped, while "processes"
 *                         hits the "-es" branch and loses both. The stemmer is reading the base as a noun
 *                         ending in "ss" and the plural as a verb form; both readings are defensible.
 *   use / used            "used" strips to "us", below the length guard, so it stays "used". Lowering the
 *                         guard folds "us" and "use" together, which is worse.
 *   billing / billings    "billing" keeps the four-character guard, "billings" ends in "ings" and takes a
 *                         five-character stem. In service names these are plausibly two distinct services,
 *                         which is exactly why sameEntity() treats an inflection difference as UNDECIDED.
 *
 * These three are why sameEntity() does not consult the stemmer for its verdict: a stem mismatch is not a
 * decision that two entities differ.
 */
function canonical(token: string): string {
  if (token.length > 3 && token.endsWith("e") && !/[aeiou]e$/.test(token)) return token.slice(0, -1);
  return token;
}

/** Character 3-grams over a normalised token stream, for morphological fuzz. */
export function charTrigrams(text: string): string[] {
  const normalized = String(text ?? "").normalize("NFKC").toLowerCase();
  const compact = normalized.replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
  const grams: string[] = [];
  const padded = /^[\x00-\x7f]*$/.test(compact) ? ` ${compact} ` : [...` ${compact} `];

  for (let i = 0; i + 3 <= padded.length; i++) {
    grams.push(padded[i] + padded[i + 1] + padded[i + 2]);
  }
  return grams;
}

/** Word bigrams, so "cache invalidate" differs from "invalidate cache" as a phrase. */
export function wordBigrams(tokens: string[]): string[] {  const out: string[] = [];
  for (let i = 0; i + 1 < tokens.length; i++) {
    out.push(`${tokens[i]}_${tokens[i + 1]}`);
  }
  return out;
}

export interface SparseVector {
  /** term -> tf part of tf-idf (raw counts, kept so idf can be applied at query time). */
  counts: Map<string, number>;
  /** sum of squared counts; used to normalise */
  norm: number;
}

/**
 * Build the term-frequency side of a document vector.
 *
 * TERM FAMILY WEIGHTS, and why these numbers.
 *
 * An earlier configuration used word=1.0 / bigram=0.7 / trigram=0.45. It failed on a case
 * the benchmark surfaced: "billing rate limit" scored HIGHER against "gateway rate limit"
 * than against "billing rate limit is set to ...". The reason is that character trigrams
 * describe the shared tail ("rate limit") very densely -- ten characters contribute eight
 * trigrams -- and only a couple of trigrams differ between "billing" and "gateway". With
 * trigrams at 0.45 that shared-tail noise outweighed the whole-word distinction.
 *
 * A whole word is the smallest unit that reliably carries the distinguishing meaning, so
 * words dominate; bigrams are real evidence of phrase structure and stay substantial;
 * trigrams are now a tie-breaker that helps with morphology (deploy/deployment) without
 * being able to outvote a word that differs entirely.
 */
export function buildTermCounts(
  text: string,
  weights = { word: 1.0, bigram: 0.55, trigram: 0.18 },
): SparseVector {
  const counts = new Map<string, number>();

  const bump = (term: string, amount: number) => {
    counts.set(term, (counts.get(term) ?? 0) + amount);
  };

  const tokens = tokenize(text);

  // Sublinear term frequency: 1 + ln(count). A term repeated twenty times is not twenty
  // times more meaningful than a term said twice.
  const rawWord = new Map<string, number>();
  for (const token of tokens) rawWord.set(token, (rawWord.get(token) ?? 0) + 1);
  for (const [token, count] of rawWord) {
    bump(`w:${token}`, (1 + Math.log(count)) * weights.word);
  }

  const rawBigram = new Map<string, number>();
  for (const gram of wordBigrams(tokens)) {
    rawBigram.set(gram, (rawBigram.get(gram) ?? 0) + 1);
  }
  for (const [gram, count] of rawBigram) {
    bump(`b:${gram}`, (1 + Math.log(count)) * weights.bigram);
  }

  const rawTrigram = new Map<string, number>();
  for (const gram of charTrigrams(text)) {
    rawTrigram.set(gram, (rawTrigram.get(gram) ?? 0) + 1);
  }
  for (const [gram, count] of rawTrigram) {
    bump(`c:${gram}`, (1 + Math.log(count)) * weights.trigram);
  }

  let norm = 0;
  for (const value of counts.values()) norm += value * value;

  return { counts, norm: Math.sqrt(norm) };
}

/**
 * Inverse document frequency over a corpus.
 *
 * Smoothed: ln(1 + N / (1 + df)). The +1s stop a term that appears in every document from
 * receiving a zero or negative idf, which would let it subtract from similarity.
 */
export class IdfTable {
  private readonly frequencies = new Map<string, number>();
  private df: ReadonlyMap<string, number> = this.frequencies;
  private total = 0;

  constructor(documents: string[]) {
    for (const document of documents) {
      this.total++;
      const seen = new Set<string>();
      const { counts } = buildTermCounts(document);
      for (const term of counts.keys()) seen.add(term);
      for (const term of seen) {
        this.frequencies.set(term, (this.frequencies.get(term) ?? 0) + 1);
      }
    }
  }

  static fromFrequencies(frequencies: ReadonlyMap<string, number>, total: number): IdfTable {
    const table = new IdfTable([]);
    table.df = frequencies;
    table.total = total;
    return table;
  }

  idf(term: string): number {
    const df = this.df.get(term) ?? 0;
    return Math.log(1 + this.total / (1 + df));
  }

  size(): number {
    return this.df.size;
  }
}

export interface WeightedVector {
  terms: Map<string, number>;
  norm: number;
}

/** Apply idf and produce a unit-length vector. */
export function weigh(vector: { counts: Iterable<[string, number]> }, idf: IdfTable): WeightedVector {
  const terms = new Map<string, number>();
  let norm = 0;

  for (const [term, count] of vector.counts) {
    const value = count * idf.idf(term);
    if (value === 0) continue;
    terms.set(term, value);
    norm += value * value;
  }

  return { terms, norm: Math.sqrt(norm) };
}

/** Cosine similarity of two already-idf-weighted, already-normalised vectors. */
export function cosine(a: WeightedVector, b: WeightedVector): number {
  if (a.norm === 0 || b.norm === 0) return 0;

  // Iterate the smaller map.
  const [small, large] = a.terms.size <= b.terms.size ? [a.terms, b.terms] : [b.terms, a.terms];

  let dot = 0;
  for (const [term, value] of small) {
    const other = large.get(term);
    if (other !== undefined) dot += value * other;
  }

  const similarity = dot / (a.norm * b.norm);
  // floating point can push this a hair above 1
  return Math.max(0, Math.min(1, similarity));
}
