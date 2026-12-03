/** @type {import('next').NextConfig} */
const nextConfig = {
  // better-sqlite3 is a native module: bundling it produces a build that succeeds and a
  // server that dies at runtime looking for a compiled binding it cannot find.
  serverExternalPackages: ["better-sqlite3"],

  // The engine is written for Node ESM, where relative imports MUST carry the `.js`
  // extension (`import ... from "./types.js"` even though the file is `types.ts`). Webpack
  // does not resolve that by default, and the alternatives are worse:
  //
  //   - dropping the extensions breaks `node --experimental-strip-types` and plain `tsx`,
  //     which is how the tests, the benchmark and the MCP server all run;
  //   - adding `.ts` to the imports breaks the emitted JavaScript.
  //
  // Rewriting the extension in the bundler keeps ONE source of truth for the engine.
  webpack: (config) => {
    config.resolve.extensionAlias = {
      ".js": [".ts", ".tsx", ".js"],
      ...(config.resolve.extensionAlias ?? {}),
    };
    return config;
  },

  eslint: { ignoreDuringBuilds: true },
};

export default nextConfig;
