import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/** Share a successful load and let later callers retry after a failure. */
export function memoiseWithReset<T>(factory: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => {
    if (pending !== undefined) return pending;
    const attempt = factory().catch((error: unknown) => {
      if (pending === attempt) pending = undefined;
      throw error;
    });
    pending = attempt;
    return attempt;
  };
}

export function memoiseCounter(
  factory: () => Promise<(text: string) => number>,
): () => Promise<(text: string) => number> {
  return memoiseWithReset(factory);
}

let tokenizer: { path: string; load: () => Promise<(text: string) => number> } | undefined;

export function prepareTokenizer() {
  const configured = process.env.CORTEXDB_TOKENIZER_PATH;
  if (!configured) return undefined;
  const path = resolve(configured);
  if (tokenizer?.path !== path) {
    tokenizer = {
      path,
      load: memoiseCounter(async () => {
        // Transformers.js 4.x wraps this same pure JS tokenizer, but importing its
        // inference bundle eagerly loads ONNX native code. Token budgeting must
        // also work on hosts where the neural runtime is not available.
        const { Tokenizer } = await import("@huggingface/tokenizers");
        const [definition, config] = await Promise.all([
          readFile(join(path, "tokenizer.json"), "utf8"),
          readFile(join(path, "tokenizer_config.json"), "utf8"),
        ]);
        const local = new Tokenizer(JSON.parse(definition), JSON.parse(config));
        return (text: string) => local.encode(text, { add_special_tokens: false }).ids.length;
      }),
    };
  }
  return tokenizer.load();
}
