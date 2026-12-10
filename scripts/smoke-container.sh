#!/usr/bin/env bash
set -euo pipefail

image="${1:?pass the CortexDB image name}"
directory="$(mktemp -d)"
config_source="$directory/tenant.json"
if command -v cygpath >/dev/null; then
  export MSYS2_ARG_CONV_EXCL='*'
  config_source="$(cygpath -m "$config_source")"
fi
containers=()
cleanup() {
  local status=$?
  for container in "${containers[@]}"; do
    if [ "$status" -ne 0 ]; then docker logs "$container" >&2 || true; fi
    docker rm -fv "$container" >/dev/null || true
  done
  rm -rf -- "$directory"
}
trap cleanup EXIT

token="$(openssl rand -hex 32)"
legacy="$(docker run -d -e "CORTEXDB_HTTP_TOKEN=$token" -p 127.0.0.1::7777 "$image")"
containers+=("$legacy")
mcp="http://$(docker port "$legacy" 7777/tcp)/mcp"

wait_for_status() {
  local url="$1" expected="$2" status
  for _ in $(seq 1 90); do
    status="$(curl -sS --max-time 2 -o /dev/null -w '%{http_code}' "$url" 2>/dev/null)" || true
    if [ "$status" = "$expected" ]; then return 0; fi
    sleep 1
  done
  echo "Expected HTTP $expected at $url, received $status" >&2
  return 1
}

wait_for_status "$mcp" 401
curl -fsS --max-time 10 -H "Authorization: Bearer $token" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"container-smoke","version":"1"}}}' \
  "$mcp" | node -e 'const result=JSON.parse(require("node:fs").readFileSync(0,"utf8")); require("node:assert/strict").equal(result.result.serverInfo.name,"cortexdb")'
docker exec "$legacy" test -f /data/cortexdb.db

digest="$(printf '%s' "$token" | sha256sum | cut -d ' ' -f 1)"
node -e 'console.log(JSON.stringify({root:"/data/projects",projects:[{tenant:"smoke",project:"search",tokens:[{role:"writer",sha256:process.argv[1]}]}]}))' "$digest" \
  > "$directory/tenant.json"
chmod 644 "$directory/tenant.json"
scoped="$(docker run -d -e CORTEXDB_TENANCY_FILE=/run/tenancy.json \
  --mount "type=bind,src=$config_source,dst=/run/tenancy.json,readonly" \
  -p 127.0.0.1::7399 "$image" node dist/cli.js serve --host 0.0.0.0 --port 7399)"
containers+=("$scoped")
rest="http://$(docker port "$scoped" 7399/tcp)"
wait_for_status "$rest/health" 200

post() {
  curl -fsS --max-time 10 -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
    --data "$2" "$rest/v1/$1"
}
post write '{"content":"The container stores facts in SQLite."}' |
  node -e 'const result=JSON.parse(require("node:fs").readFileSync(0,"utf8")); require("node:assert/strict").ok(result.result.id)'
post search '{"query":"container stores facts SQLite"}' |
  node -e 'require("node:assert/strict").match(require("node:fs").readFileSync(0,"utf8"),/The container stores facts in SQLite\./)'
docker exec "$scoped" test -f /data/projects/tenant-smoke/project-search/memory.db
