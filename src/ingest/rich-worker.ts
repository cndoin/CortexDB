import { parentPort, workerData } from "node:worker_threads";
import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";

const maxText = 1_000_000;

async function readPdf(data: Uint8Array): Promise<string> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const root = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
  const resourcePath = (directory: string) => {
    const path = join(root, directory);
    return path.split(sep).join("/") + "/";
  };
  const task = getDocument({
    data,
    standardFontDataUrl: resourcePath("standard_fonts"),
    cMapUrl: resourcePath("cmaps"),
    cMapPacked: true,
    wasmUrl: resourcePath("wasm"),
    useWorkerFetch: false,
    disableFontFace: true,
    enableXfa: false,
    stopAtErrors: true,
  });
  try {
    const document = await task.promise;
    if (document.numPages > 250) throw new Error("exceeds the 250-page PDF cap");
    const pages: string[] = [];
    let length = 0;
    for (let i = 1; i <= document.numPages; i++) {
      const page = await document.getPage(i);
      try {
        const { items } = await page.getTextContent();
        const text = items.map((item) => "str" in item ? item.str + (item.hasEOL ? "\n" : "") : "").join("");
        length += text.length;
        if (length > maxText) throw new Error("exceeds the extracted text cap");
        pages.push(text);
      } finally {
        page.cleanup();
      }
    }
    return pages.join("\n\n");
  } finally {
    await task.destroy();
  }
}

async function readDocx(data: Uint8Array): Promise<string> {
  const { default: mammoth } = await import("mammoth");
  const { value } = await mammoth.extractRawText({ buffer: Buffer.from(data) });
  if (value.length > maxText) throw new Error("exceeds the extracted text cap");
  return value;
}

const { format, data } = workerData as { format: ".pdf" | ".docx"; data: Uint8Array };
try {
  parentPort!.postMessage({ text: await (format === ".pdf" ? readPdf(data) : readDocx(data)) });
} catch (error) {
  parentPort!.postMessage({ error: error instanceof Error ? error.message : "document parsing failed" });
}
