/** Parse a JSON wire message only if each object has unique, decoded keys.
 * Native JSON.parse handles the JSON grammar and value semantics. A second
 * token walk preserves the information native parsing loses: duplicate
 * object members (including equivalent escaped names). Do not infer this
 * from a regular expression or search inside quoted string contents.
 */
export function parseUniqueJson(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  let index = 0;

  const fail = (): never => { throw new SyntaxError("ambiguous or invalid JSON response"); };
  const whitespace = (c: string | undefined): boolean => c === " " || c === "\t" || c === "\n" || c === "\r";
  function skipWhitespace() {
    while (whitespace(text[index])) index++;
  }
  /** Advance over one JSON string. Native parsing already validated escapes;
   * skip the escaped character so an escaped quote cannot end the token. */
  function scanString(): [number, number] {
    if (text[index] !== '"') return fail();
    const start = index++;
    while (index < text.length) {
      const c = text[index++];
      if (c === "\\") index++;
      else if (c === '"') return [start, index];
    }
    return fail();
  }

  function value(depth: number): void {
    // Protect the token walk from untrusted call-stack depth. Failure is a
    // protocol error/unknown outcome, never affirmative proof of rejection.
    if (depth > 512) fail();
    skipWhitespace();
    const c = text[index];
    if (c === "{") {
      index++;
      skipWhitespace();
      if (text[index] === "}") { index++; return; }
      const keys = new Set<string>();
      for (;;) {
        skipWhitespace();
        const [start, end] = scanString();
        const key = JSON.parse(text.slice(start, end)) as string;
        if (keys.has(key)) fail();
        keys.add(key);
        skipWhitespace();
        if (text[index++] !== ":") fail();
        value(depth + 1);
        skipWhitespace();
        const delimiter = text[index++];
        if (delimiter === "}") return;
        if (delimiter !== ",") fail();
      }
    }
    if (c === "[") {
      index++;
      skipWhitespace();
      if (text[index] === "]") { index++; return; }
      for (;;) {
        value(depth + 1);
        skipWhitespace();
        const delimiter = text[index++];
        if (delimiter === "]") return;
        if (delimiter !== ",") fail();
      }
    }
    if (c === '"') { scanString(); return; }

    // Native JSON.parse has validated the primitive token. Check non-finite
    // numeric overflow, which native JSON.parse accepts (for example 1e400).
    const start = index;
    while (index < text.length && !whitespace(text[index]) &&
      text[index] !== "," && text[index] !== "]" && text[index] !== "}") index++;
    if (start === index) fail();
    const primitive = text.slice(start, index);
    if (primitive !== "null" && primitive !== "true" && primitive !== "false" &&
      !Number.isFinite(Number(primitive))) fail();
  }

  value(0);
  skipWhitespace();
  if (index !== text.length) fail();
  return parsed;
}
