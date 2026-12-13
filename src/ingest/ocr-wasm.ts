// Separate process so a malformed image cannot keep a worker alive in the CLI.
import { createRequire } from "node:module";
import { constants, copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OCR_LANGUAGE } from "./ocr.js";

const load = createRequire(import.meta.url);
const language = process.argv[2];
if (!OCR_LANGUAGE.test(language ?? "")) process.exit(2);
const directory = process.argv[3];
try {
  const { createWorker } = load("tesseract.js");
  for (const code of new Set(language.split("+"))) {
    const { langPath } = load("@tesseract.js-data/" + code);
    const name = code + ".traineddata.gz";
    copyFileSync(join(langPath, name), join(directory, name), constants.COPYFILE_EXCL);
  }
  // An explicit local language path disables the engine's default CDN lookup.
  const worker = await createWorker(language, 1, {
    langPath: directory, cacheMethod: "none", errorHandler: () => {},
  });
  try {
    const { data } = await worker.recognize(readFileSync(0));
    process.stdout.write(data.text);
  } finally {
    await worker.terminate();
  }
} catch (error) {
  process.exitCode = ["MODULE_NOT_FOUND", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "") ? 2 : 1;
}
