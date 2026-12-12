import { defaultTreeAdapter, parse, type DefaultTreeAdapterTypes } from "parse5";

const ignored = new Set([
  "head", "script", "style", "template", "noscript", "iframe", "object", "canvas", "svg", "math", "textarea",
]);
const blocks = new Set([
  "address", "article", "aside", "blockquote", "br", "caption", "dd", "details", "div", "dl", "dt",
  "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6",
  "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section", "summary", "table", "tbody",
  "td", "th", "thead", "tfoot", "tr", "ul",
]);

/** Extract document text without creating a browser or evaluating page content. */
export function readHtml(data: Uint8Array, maxText: number): string {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(data);
  const document = parse(source);
  const parts: string[] = [];
  let length = 0;
  const append = (value: string) => {
    length += value.length;
    if (length > maxText) throw new Error("exceeds the extracted text cap");
    parts.push(value);
  };

  type Frame = { node: DefaultTreeAdapterTypes.ParentNode; index: number; block: boolean };
  const stack: Frame[] = [{ node: document, index: 0, block: false }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    const child = frame.node.childNodes[frame.index++];
    if (!child) {
      if (frame.block) append("\n");
      stack.pop();
    } else if (defaultTreeAdapter.isTextNode(child)) {
      append(child.value.replace(/[\t\n\f\r ]+/g, " "));
    } else if (defaultTreeAdapter.isElementNode(child) && !ignored.has(child.tagName) &&
        !child.attrs.some(({ name, value }) => name === "hidden" ||
          (name === "aria-hidden" && value.trim().toLowerCase() === "true"))) {
      const block = blocks.has(child.tagName);
      if (block) append("\n");
      stack.push({ node: child, index: 0, block });
    }
  }
  return parts.join("").split("\n").map((line) => line.trim()).filter(Boolean).join("\n");
}
