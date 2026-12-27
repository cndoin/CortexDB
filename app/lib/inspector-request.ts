/** Bounded input parsing for the local Inspector. Keep UI and API limits identical. */
export const MAX_INSPECTOR_QUERY = 8_192;
export const MAX_INSPECTOR_BUDGET = 65_536;
export const MAX_INSPECTOR_TOP_K = 500;
const MAX_BODY_BYTES = 64 * 1024;

export class InspectorRequestError extends Error {
  constructor(message: string, public readonly status = 400) { super(message); }
}

export async function readInspectorJson(request: Request): Promise<Record<string, unknown>> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) {
    throw new InspectorRequestError("Request exceeds 64 KiB", 413);
  }
  const reader = request.body?.getReader();
  if (!reader) throw new InspectorRequestError("Expected a JSON object");
  const decoder = new TextDecoder("utf-8", {fatal:true});
  let size = 0, json = "";
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        void reader.cancel().catch(()=>{});
        throw new InspectorRequestError("Request exceeds 64 KiB", 413);
      }
      json += decoder.decode(value,{stream:true});
    }
    json += decoder.decode();
    const data: unknown = JSON.parse(json);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new InspectorRequestError("Expected a JSON object");
    return data as Record<string,unknown>;
  } catch (error) {
    if (error instanceof InspectorRequestError) throw error;
    throw new InspectorRequestError("Expected a valid UTF-8 JSON object");
  } finally {
    reader.releaseLock();
  }
}

export function inspectorQuery(input: Record<string,unknown>): string {
  const query=input.query;
  if (typeof query !== "string" || !query.trim() || query.length > MAX_INSPECTOR_QUERY) {
    throw new InspectorRequestError("Query must be a non-empty string of at most 8192 characters");
  }
  return query.trim();
}

export function inspectorTopK(input: Record<string,unknown>): number {
  const n=input.topK===undefined?10:input.topK;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n<1 || n>MAX_INSPECTOR_TOP_K) {
    throw new InspectorRequestError("topK must be an integer from 1 to 500");
  }
  return n;
}

export function inspectorCompileOptions(input: Record<string,unknown>): {maxTokens:number;guardrailReserve:number} {
  const maxTokens=input.max_tokens===undefined?400:input.max_tokens;
  const guardrailReserve=input.guardrail_reserve===undefined?.4:input.guardrail_reserve;
  if (typeof maxTokens !== "number" || !Number.isSafeInteger(maxTokens) || maxTokens<1 || maxTokens>MAX_INSPECTOR_BUDGET) {
    throw new InspectorRequestError("max_tokens must be an integer from 1 to 65536");
  }
  if (typeof guardrailReserve !== "number" || !Number.isFinite(guardrailReserve) || guardrailReserve<0 || guardrailReserve>1) {
    throw new InspectorRequestError("guardrail_reserve must be a number from 0 to 1");
  }
  return {maxTokens,guardrailReserve};
}
