#!/usr/bin/env bash
# Runs the fake Notion's walk (docs/contributing/preview-fake-notion.md) without Docker: the sidecar
# and the orchestrator from source, on a PostgreSQL database of their own that is dropped at the end,
# seeded as the preview is and driven over HTTP by smoke.mjs. It takes about two minutes: one write
# waits out the orchestrator's 90-second call timeout.
#
#   scripts/preview/fake-notion/smoke.sh
#
# Ports 3128, 8082, 8084 and 18095 to 18097 must be free. It reads:
#   R1_ADMIN_DATABASE_URL  the PostgreSQL to create the database on;
#                          postgresql://agent_platform:agent_platform@127.0.0.1:5432/postgres by default
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
admin="${R1_ADMIN_DATABASE_URL:-postgresql://agent_platform:agent_platform@127.0.0.1:5432/postgres}"
database="fake_notion_smoke_$$"
work="$(mktemp -d "${TMPDIR:-/tmp}/fake-notion-smoke.XXXXXX")"
pids=()

cleanup() {
  local status=$?
  if [[ $status -ne 0 ]]; then tail -n 40 "$work"/*.log >&2 || true; fi
  for pid in ${pids[@]+"${pids[@]}"}; do
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
  psql "$admin" -qc "DROP DATABASE IF EXISTS $database WITH (FORCE)" || true
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

wait_for() { # url
  for _ in $(seq 60); do
    if curl -fsS -o /dev/null "$1" 2>/dev/null; then return; fi
    sleep 1
  done
  echo "smoke: $1 did not answer within 60 seconds" >&2
  return 1
}

FAKE_NOTION_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
export FAKE_NOTION_TOKEN
FAKE_NOTION_BIND=127.0.0.1 FAKE_NOTION_PUBLIC_URL=http://127.0.0.1:8082 node "$here/server.mjs" >"$work/fake-notion.log" 2>&1 &
pids+=($!)
wait_for http://127.0.0.1:8082/calls

psql "$admin" -qc "CREATE DATABASE $database"
mkdir "$work/notes" "$work/workspaces"
export DATABASE_URL="${admin%/*}/$database"
export ADAPTER_PROXY_URL=http://127.0.0.1:3128
export AUTH_MODE=compat-cookie
SECRETS_MASTER_KEY="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
export SECRETS_MASTER_KEY
export NOTES_ROOT="$work/notes" WORKSPACE_ROOT="$work/workspaces"
# The orchestrator lists the sandboxes when it starts. This sandbox host has none, and starts none:
# neither coach needs a machine.
node -e '
  const pagination = { page: 1, pageSize: 100, totalItems: 0, totalPages: 0, hasNextPage: false };
  require("node:http")
    .createServer((_request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ items: [], pagination }));
    })
    .listen(18097, "127.0.0.1");
' >"$work/sandbox-host.log" 2>&1 &
pids+=($!)
export OPENSANDBOX_URL=http://127.0.0.1:18097 OPENSANDBOX_API_KEY=unused SANDBOX_IMAGE=unused
export HOST=127.0.0.1 PORT=18095 HARNESS_MCP_PORT=18096 MODELS_DEV_URL=
cd "$repo/apps/orchestrator"
# The fake's host has no address here, so the orchestrator's OAuth requests, which use no proxy in the
# preview, reach it through the fake's proxy too.
NODE_USE_ENV_PROXY=1 HTTP_PROXY=http://127.0.0.1:3128 NO_PROXY=127.0.0.1,localhost \
  node --import tsx src/server.ts >"$work/orchestrator.log" 2>&1 &
pids+=($!)
base="http://127.0.0.1:$PORT"
wait_for "$base/health"

org="$(curl -fsS "$base/api/orgs" | python3 -c 'import json, sys; print(json.load(sys.stdin)[0]["id"])')"
printf '%s' "$FAKE_NOTION_TOKEN" | node --import tsx "$here/seed.ts" "$org" http://127.0.0.1:8082/v1
node "$here/smoke.mjs" "$base" http://127.0.0.1:8082
