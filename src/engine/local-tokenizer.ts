import { resolve } from "node:path";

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
        const { AutoTokenizer } = await import("@huggingface/transformers");
        const local = await AutoTokenizer.from_pretrained(path, { local_files_only: true });
        return (text: string) => local.encode(text, { add_special_tokens: false }).length;
      }),
    };
  }
  return tokenizer.load();
}
