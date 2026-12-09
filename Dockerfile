# CortexDB — container image.
#
# WHAT THIS IMAGE IS FOR. The npm package is the normal install: `npx cortexdb mcp` needs Node and nothing
# else. A container exists for the case where you do not want Node on the host -- a shared memory server for
# several agents on one machine, or a reproducible environment for the benchmark.
#
# THREE DECISIONS WORTH STATING, because each is a place a container usually goes wrong:
#
#   1. THREE STAGES. `deps` installs with a toolchain so better-sqlite3 can compile if no prebuilt binary
#      matches; `build` compiles TypeScript; `runtime` copies only the compiled output and production
#      dependencies. A single-stage image ships the compiler, the headers and the npm cache.
#
#   2. NON-ROOT. The image runs as `node` (uid 1000, which the official image already provides). A memory
#      database owned by root cannot be read back by the user who mounted the volume, and a write endpoint
#      running as root is a privilege escalation waiting for a bug.
#
#   3. THE MODEL WEIGHTS ARE IN THE IMAGE. `models/Xenova/all-MiniLM-L6-v2` is 22 MB and committed to the
#      repository precisely so no build or run step downloads anything. An image that fetched weights at
#      startup would fail in an air-gapped network and would not be reproducible.

# ---------------------------------------------------------------- dependencies
FROM node:22-bookworm-slim AS deps

WORKDIR /app

# A toolchain is installed because better-sqlite3 needs to compile when no prebuilt binary matches the
# platform. `--ignore-scripts` is deliberately NOT used: skipping the native build is what makes an image
# that starts and then fails on the first query.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# ---------------------------------------------------------------- build
FROM deps AS build

# The dev dependencies are needed only here: tsc and the Next.js toolchain.
RUN npm ci --no-audit --no-fund

COPY tsconfig.json tsconfig.cli.json ./
COPY scripts ./scripts
COPY src ./src
# The Inspector is not built into this image: it is a separate deployment, and building it would add ~200 MB
# of Next.js output for a server that answers MCP over stdio or HTTP.
RUN npm run build:cli

# ---------------------------------------------------------------- runtime
FROM node:22-bookworm-slim AS runtime

WORKDIR /app

# `tini` reaps zombies and forwards SIGTERM. Without an init, a `docker stop` waits for the timeout and the
# process is killed rather than shut down -- which for a database means the WAL is not checkpointed.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini ca-certificates \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    CORTEXDB_PATH=/data/cortexdb.db \
    CORTEXDB_HTTP_PORT=7777 \
    CORTEXDB_HTTP_HOST=0.0.0.0

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node models ./models

# The volume is created owned by `node`, so a fresh named volume is writable without a chown step on the host.
RUN mkdir -p /data && chown -R node:node /data

USER node

VOLUME ["/data"]

# 7777 is the MCP endpoint. A healthcheck over MCP would need a protocol client, which a shell cannot be; the
# readiness line the server writes to stderr is the signal, and `docker logs` shows it.
EXPOSE 7777

# THE REST PORT IS WHAT MAKES AN ORCHESTRATOR HEALTHCHECK POSSIBLE. `/health` answers without a token precisely so
# a probe can wait for readiness without holding a secret -- it reports `{ok: true}` and nothing else to an
# anonymous caller. Run `serve` instead of `mcp` to get it:
#
#   docker run -p 7399:7399 IMAGE node dist/cli.js serve --host 0.0.0.0 --port 7399
#
# The token is then required (a non-loopback bind refuses to start without one), and the probe below still works
# because /health is exempt. Set CORTEXDB_HTTP_TOKEN to your own value.
EXPOSE 7399
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:7399/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/cli.js", "mcp"]
