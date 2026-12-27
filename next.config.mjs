import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const installedPackage = /[/\\]node_modules[/\\]/.test(fileURLToPath(import.meta.url));
const packageRoot = fileURLToPath(new URL(".", import.meta.url));
const packageName = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).name;

/** @type {import('next').NextConfig} */
const nextConfig = {
  // better-sqlite3 is a native module: bundling it produces a build that succeeds and a
  // server that dies at runtime looking for a compiled binding it cannot find.
  serverExternalPackages: ["better-sqlite3", "better-sqlite3-multiple-ciphers", "usearch", "@huggingface/transformers"],
  // The npm package includes the Inspector source. SWC otherwise skips TypeScript
  // under node_modules when the installed CLI builds the Inspector on first use. Use the
  // actual manifest name (including its npm scope) so this also works after package renames.
  ...(installedPackage ? { transpilePackages: [packageName] } : {}),

  // The engine is written for Node ESM, where relative imports MUST carry the `.js`
  // extension (`import ... from "./types.js"` even though the file is `types.ts`). Webpack
  // does not resolve that by default, and the alternatives are worse:
  //
  //   - dropping the extensions breaks `node --experimental-strip-types` and plain `tsx`,
  //     which is how the tests, the benchmark and the MCP server all run;
  //   - adding `.ts` to the imports breaks the emitted JavaScript.
  //
  // Rewriting the extension in the bundler keeps ONE source of truth for the engine.
  webpack: (config, { isServer }) => {
    // NODE_PATH can resolve a driver outside the app tree, where Next's automatic
    // externalization does not apply. Keep the native binding a Node runtime import.
    if (isServer) {
      const external = { usearch: "commonjs usearch" };
      if (installedPackage) {
        // When the Inspector itself is under node_modules, Next's package-level
        // transpile include also covers nested dependencies. Preserve native SQLite
        // binding lookup and Transformers' dynamic ESM/ONNX asset resolution at runtime.
        config.externals.unshift({
          ...external,
          "better-sqlite3": "commonjs better-sqlite3",
          "better-sqlite3-multiple-ciphers": "commonjs better-sqlite3-multiple-ciphers",
          "@huggingface/transformers": "import @huggingface/transformers",
        });
      } else {
        config.externals.unshift(external);
      }
    }
    // Next's tsconfig alias resolver skips requests originating in node_modules.
    config.resolve.alias = { ...config.resolve.alias, "@": packageRoot };
    config.resolve.extensionAlias = {
      ".js": [".ts", ".tsx", ".js"],
      ...(config.resolve.extensionAlias ?? {}),
    };
    return config;
  },

};

export default nextConfig;
