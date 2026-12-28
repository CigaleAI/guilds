#!/usr/bin/env bash
# Serves this checkout's stack as a preview: at the random trycloudflare.com hostname of a Cloudflare
# quick tunnel, behind the password Caddy asks for (docker-compose.preview.yml), with the operator,
# a model provider on the given key, its model as the organisation's default, a guild and an agent
# seeded.
#
# It runs a copy of this checkout under its own Compose project, port, image tag and state
# directory, all named by the port, so it never touches a stack or an .env of yours. `up` replaces
# a preview already up on the same port and prints one line, the preview's URL. `down` removes the
# preview: its containers, its image and its state directory.
#
#   scripts/preview-stack.sh up
#   scripts/preview-stack.sh down
#
# `up` reads:
#   PREVIEW_PASSWORD       required; the password of the user `preview`. Only its bcrypt hash is written
#   PREVIEW_MODEL_KEY      required; the model provider's key, sent to the box and written to no file
#   PREVIEW_MODEL          required; a {provider}/{model} id, the provider being the part before the first slash
#   PREVIEW_RUNTIME_IMAGE  the agent runtime image, pulled; ghcr.io/cigaleai/guilds-agent-runtime:latest by default.
#                          The preview runs it with this checkout's agent scripts, in an image built locally
#   PREVIEW_PORT           the orchestrator's loopback port; 18090 by default. `down` reads it too
#   PREVIEW_FAKE_MCP       1 adds a rotating connector and a scripted model to the preview
#                          (docs/contributing/preview-fake-mcp.md); any other value leaves them out
#   PREVIEW_ROUTINES_UPGRADE  1 adds access requests recorded before the routine tools were renamed
#                          (docs/contributing/preview-routines-upgrade.md); any other value leaves them out
#   PREVIEW_ROUTINES_CHAT  1 adds agents on a scripted model that create and delete routines in chat
#                          (docs/contributing/preview-routines-chat.md); any other value leaves them out
#   PREVIEW_INSTANCES_HOLD  1 adds agents on a scripted model that holds their runs until a tester releases them
#                          (docs/contributing/preview-instances-hold.md); any other value leaves them out
#   PREVIEW_RUNS_HISTORY   1 adds agents on a scripted model with a history of runs
#                          (docs/contributing/preview-runs-history.md); any other value leaves them out
#   PREVIEW_STALE_MCP      1 adds a connector with stale tool listings to the preview
#                          (docs/contributing/preview-stale-mcp.md); any other value leaves it out
#
# `up` refuses any two of PREVIEW_FAKE_MCP, PREVIEW_ROUTINES_CHAT, PREVIEW_INSTANCES_HOLD and
# PREVIEW_RUNS_HISTORY together: each sets the organisation's Local model provider.
#
# The preview's agents may have two instances each (MAX_INSTANCES_PER_AGENT=2, written to the copy's
# .env only), so a reviewer can add a second instance; an install keeps its default of one.
#
# Unset in the preview workflow (.github/workflows/preview.yml), each of the last six is 1 when the
# pull request whose event started the job carries its label (`preview-fake-mcp`,
# `preview-routines-upgrade`, `preview-routines-chat`, `preview-instances-hold`,
# `preview-runs-history`, `preview-stale-mcp`), read from GITHUB_EVENT_PATH.
set -euo pipefail

# The stack takes its values from the copy's .env, never from the caller's shell or a Makefile's exports.
unset STATE_ROOT POSTGRES_PASSWORD OPENSANDBOX_API_KEY SECRETS_MASTER_KEY SANDBOX_IMAGE AUTH_MODE \
  SENTRY_ENVIRONMENT PUBLIC_BASE_URL HARNESS_MCP_PUBLISH HARNESS_MCP_SANDBOX_HOST HARNESS_MCP_URL

repo="$(cd "$(dirname "$0")/.." && pwd)"
port="${PREVIEW_PORT:-18090}"
runtime_image="${PREVIEW_RUNTIME_IMAGE:-ghcr.io/cigaleai/guilds-agent-runtime:latest}"
project="guilds-preview-$port"
# A physical path: OpenSandbox mounts workspaces by the path the host gives them.
state="$(cd "${TMPDIR:-/tmp}" && pwd -P)/$project"
tree="$state/tree"
hash_file="scripts/preview/.caddy-hash"
export ORCHESTRATOR_IMAGE="$project:local"
export ORCHESTRATOR_PORT="$port"
# The MCP port subscription agents' harnesses reach, the one after the orchestrator's.
export HARNESS_MCP_PORT="$((port + 1))"
base="http://127.0.0.1:$port"
compose=(docker compose --project-name "$project" -f docker-compose.yml -f docker-compose.preview.yml)
logged=(orchestrator caddy cloudflared)

fail() {
  echo "preview: $*" >&2
  exit 1
}

remove_preview() {
  if [[ -f "$tree/.env" ]]; then
    (cd "$tree" && "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1) || true
  fi
  # `down` reads no optional Compose file, so it leaves the network each of them adds.
  docker network rm "${project}_fake-mcp" >/dev/null 2>&1 || true
  docker network rm "${project}_routines-chat" >/dev/null 2>&1 || true
  docker network rm "${project}_instances-hold" >/dev/null 2>&1 || true
  docker network rm "${project}_runs-history" >/dev/null 2>&1 || true
  docker network rm "${project}_stale-mcp" >/dev/null 2>&1 || true
  docker image rm "$ORCHESTRATOR_IMAGE" >/dev/null 2>&1 || true
  rm -f "$tree/$hash_file"
  # PostgreSQL's files can belong to another user on Linux.
  rm -rf "$state" 2>/dev/null || docker run --rm --volume "$state:/state" postgres:17 rm -rf /state/tree >/dev/null 2>&1 || true
  rm -rf "$state" 2>/dev/null || true
}

# A failed `up` shows the services' last lines and leaves nothing behind.
remove_failed_preview() {
  local status=$?
  if [[ $status -ne 0 ]]; then
    if [[ -f "$tree/.env" ]]; then
      (cd "$tree" && "${compose[@]}" logs --tail 40 "${logged[@]}" >&2 2>/dev/null) || true
    fi
    remove_preview
  fi
  exit $status
}

# Gives a variable its value in .env, which keeps the mode setup gave it.
set_env() {
  local others
  others="$(grep -v "^$1=" .env || true)"
  printf '%s\n%s=%s\n' "$others" "$1" "$2" >.env
}

# A curl config that names the preview's user and password, read on stdin, so the password is on no
# command line.
credentials_config() {
  local password="${PREVIEW_PASSWORD//\\/\\\\}"
  password="${password//\"/\\\"}"
  printf 'user = "preview:%s"\n' "$password"
}

# The `id` of the JSON object or first array item on stdin.
id_of() {
  python3 -c 'import json, sys; d = json.load(sys.stdin); print((d[0] if isinstance(d, list) else d)["id"])'
}

# Whether this preview carries the rotating connector: PREVIEW_FAKE_MCP when set, else the label on
# the pull request of the workflow event that started the job.
wants_fake_mcp() {
  if [[ -n "${PREVIEW_FAKE_MCP+set}" ]]; then
    [[ "$PREVIEW_FAKE_MCP" == 1 ]]
    return
  fi
  [[ -n "${GITHUB_EVENT_PATH:-}" && -f "$GITHUB_EVENT_PATH" ]] || return 1
  python3 -c 'import json, sys; e = json.load(open(sys.argv[1])); sys.exit(0 if any(l.get("name") == "preview-fake-mcp" for l in (e.get("pull_request") or {}).get("labels", [])) else 1)' "$GITHUB_EVENT_PATH"
}

# Adds the rotating connector's container to the preview. The tokens its login starts with are this
# preview's own and are written to no file.
add_fake_mcp() {
  FAKE_MCP_ACCESS_TOKEN="$(python3 -c 'import secrets; print("fake_" + secrets.token_hex(16))')"
  FAKE_MCP_REFRESH_TOKEN="$(python3 -c 'import secrets; print("fake_" + secrets.token_hex(16))')"
  export FAKE_MCP_ACCESS_TOKEN FAKE_MCP_REFRESH_TOKEN
  compose+=(-f docker-compose.preview-fake-mcp.yml)
  logged+=(fake-mcp)
}

# Connects the organisation $1 to the rotating connector and the scripted model, with an agent in the
# guild $2. The seed runs in the orchestrator's container, on a copy that is no part of its image,
# with the tokens on stdin.
seed_fake_mcp() {
  local folder=scripts/preview/fake-mcp
  if ! {
    "${compose[@]}" exec -T orchestrator mkdir -p "/app/$folder" </dev/null &&
      "${compose[@]}" cp "$folder/fixture.mjs" "orchestrator:/app/$folder/fixture.mjs" &&
      "${compose[@]}" cp "$folder/seed.ts" "orchestrator:/app/$folder/seed.ts" &&
      printf '%s\n' "$FAKE_MCP_ACCESS_TOKEN" "$FAKE_MCP_REFRESH_TOKEN" |
      "${compose[@]}" exec -T orchestrator node --import tsx "/app/$folder/seed.ts" "$1" "$2" http://fake-mcp:8082/v1
  } >&2; then
    fail "the rotating connector could not be seeded"
  fi
}

# Fails unless the preview agent may have two instances and its machine has a free slot for the
# second: the limit the orchestrator applies, read back, not the value written to .env.
check_instance_room() {
  local agent
  agent="$(curl -fsS "$base/api/guilds/$2/agents" | id_of)" || fail "the preview agent could not be read"
  curl -fsS "$base/api/agents/$agent/instances" >"$state/instances.json" || fail "the preview agent's instances could not be read"
  curl -fsS "$base/api/orgs/$1/machines" >"$state/machines.json" || fail "the organisation's machines could not be read"
  python3 - "$state/instances.json" "$state/machines.json" "$agent" <<'PY' || fail "the preview has no room for a second instance"
import json, sys
instances = json.load(open(sys.argv[1]))
machines = json.load(open(sys.argv[2]))
if instances["max_instances"] != 2:
    sys.exit(f"preview: the agent may have {instances['max_instances']} instances, not 2")
machine = next((m for m in machines if any(a["id"] == sys.argv[3] for a in m["agents"])), None)
if machine is None:
    sys.exit("preview: the agent is on no machine")
taken = sum(len(a["slots"]) for a in machine["agents"]) + machine["hidden_slots"]
if taken + 1 > 32:
    sys.exit(f"preview: {machine['name']} has {32 - taken} free slots, not one for a second instance")
PY
}

# Builds the pulled runtime image, pinned by its digest, with this checkout's agent scripts and the
# launcher the browser start script runs in place of its own, installed as runtime/Dockerfile
# installs them, so the preview's machines run the scripts under review; the build checks the image
# can run the launcher. The image is tagged by its content and never pushed. Prints its tag; its
# identity, for the deployment's log, goes to stderr.
runtime_with_checkout_scripts() {
  local name="${runtime_image%@*}" base context tag id
  [[ "${name##*/}" != *:* ]] || name="${name%:*}"
  base="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$runtime_image" |
    awk -v prefix="$name@" 'index($0, prefix) == 1 { print; exit }')"
  [[ -n "$base" ]] || fail "$runtime_image has no digest from $name"
  context="$(mktemp -d "$state/runtime.XXXXXX")"
  install -m 755 runtime/agent-browser-start runtime/agent-cli-start runtime/agent-stop runtime/guilds-websockify "$context/"
  install -m 644 runtime/agent-lib.sh "$context/"
  printf '%s\n' "FROM $base" \
    "COPY agent-browser-start agent-cli-start agent-stop guilds-websockify /usr/local/bin/" \
    "COPY agent-lib.sh /usr/local/lib/guilds/agent-lib.sh" \
    "RUN /usr/local/bin/guilds-websockify --help >/dev/null" >"$context/Dockerfile"
  tag="guilds-preview-runtime:$(cat "$context"/* | sha256sum | cut -c 1-12)"
  id="$(docker build --quiet --tag "$tag" "$context")" || fail "the runtime image with this checkout's agent scripts did not build"
  rm -rf "$context"
  echo "preview: runtime $tag $id is $base with the agent scripts of $(git -C "$repo" rev-parse HEAD)" >&2
  echo "$tag"
}

# Whether this preview carries the requests recorded before the routines rename:
# PREVIEW_ROUTINES_UPGRADE when set, else the label on the pull request of the workflow event that
# started the job.
wants_routines_upgrade() {
  if [[ -n "${PREVIEW_ROUTINES_UPGRADE+set}" ]]; then
    [[ "$PREVIEW_ROUTINES_UPGRADE" == 1 ]]
    return
  fi
  [[ -n "${GITHUB_EVENT_PATH:-}" && -f "$GITHUB_EVENT_PATH" ]] || return 1
  python3 -c 'import json, sys; e = json.load(open(sys.argv[1])); sys.exit(0 if any(l.get("name") == "preview-routines-upgrade" for l in (e.get("pull_request") or {}).get("labels", [])) else 1)' "$GITHUB_EVENT_PATH"
}

# Adds to the organisation $1 each tester's guild, agents and open access request. The seed runs in
# the orchestrator's container, on a copy that is no part of its image.
seed_routines_upgrade() {
  local folder=scripts/preview/routines-upgrade
  if ! {
    "${compose[@]}" exec -T orchestrator mkdir -p "/app/$folder" </dev/null &&
      "${compose[@]}" cp "$folder/fixture.mjs" "orchestrator:/app/$folder/fixture.mjs" &&
      "${compose[@]}" cp "$folder/proposals.json" "orchestrator:/app/$folder/proposals.json" &&
      "${compose[@]}" cp "$folder/seed.ts" "orchestrator:/app/$folder/seed.ts" &&
      "${compose[@]}" exec -T orchestrator node --import tsx "/app/$folder/seed.ts" "$1" </dev/null
  } >&2; then
    fail "the requests recorded before the routines rename could not be seeded"
  fi
}

# Whether this preview carries the routines chat: PREVIEW_ROUTINES_CHAT when set, else the label on the
# pull request of the workflow event that started the job.
wants_routines_chat() {
  if [[ -n "${PREVIEW_ROUTINES_CHAT+set}" ]]; then
    [[ "$PREVIEW_ROUTINES_CHAT" == 1 ]]
    return
  fi
  [[ -n "${GITHUB_EVENT_PATH:-}" && -f "$GITHUB_EVENT_PATH" ]] || return 1
  python3 -c 'import json, sys; e = json.load(open(sys.argv[1])); sys.exit(0 if any(l.get("name") == "preview-routines-chat" for l in (e.get("pull_request") or {}).get("labels", [])) else 1)' "$GITHUB_EVENT_PATH"
}

# Adds the scripted model's container to the preview.
add_routines_chat() {
  compose+=(-f docker-compose.preview-routines-chat.yml)
  logged+=(routines-chat)
}

# Adds to the organisation $1 each tester's guild, agent and routine, on the scripted model. The seed
# runs in the orchestrator's container, on a copy that is no part of its image.
seed_routines_chat() {
  local folder=scripts/preview/routines-chat
  if ! {
    "${compose[@]}" exec -T orchestrator mkdir -p "/app/$folder" </dev/null &&
      "${compose[@]}" cp "$folder/fixture.mjs" "orchestrator:/app/$folder/fixture.mjs" &&
      "${compose[@]}" cp "$folder/seed.ts" "orchestrator:/app/$folder/seed.ts" &&
      "${compose[@]}" exec -T orchestrator node --import tsx "/app/$folder/seed.ts" "$1" </dev/null
  } >&2; then
    fail "the routines chat could not be seeded"
  fi
}

# Whether this preview carries the held instances: PREVIEW_INSTANCES_HOLD when set, else the label on
# the pull request of the workflow event that started the job.
wants_instances_hold() {
  if [[ -n "${PREVIEW_INSTANCES_HOLD+set}" ]]; then
    [[ "$PREVIEW_INSTANCES_HOLD" == 1 ]]
    return
  fi
  [[ -n "${GITHUB_EVENT_PATH:-}" && -f "$GITHUB_EVENT_PATH" ]] || return 1
  python3 -c 'import json, sys; e = json.load(open(sys.argv[1])); sys.exit(0 if any(l.get("name") == "preview-instances-hold" for l in (e.get("pull_request") or {}).get("labels", [])) else 1)' "$GITHUB_EVENT_PATH"
}

# Adds the scripted model's container to the preview.
add_instances_hold() {
  compose+=(-f docker-compose.preview-instances-hold.yml)
  logged+=(instances-hold)
}

# Adds to the organisation $1 each tester's guild and agents, on the tester's scripted model. The seed
# runs in the orchestrator's container, on a copy that is no part of its image.
seed_instances_hold() {
  local folder=scripts/preview/instances-hold
  if ! {
    "${compose[@]}" exec -T orchestrator mkdir -p "/app/$folder" </dev/null &&
      "${compose[@]}" cp "$folder/fixture.mjs" "orchestrator:/app/$folder/fixture.mjs" &&
      "${compose[@]}" cp "$folder/seed.ts" "orchestrator:/app/$folder/seed.ts" &&
      "${compose[@]}" exec -T orchestrator node --import tsx "/app/$folder/seed.ts" "$1" </dev/null
  } >&2; then
    fail "the held instances could not be seeded"
  fi
}

# Whether this preview carries the run history: PREVIEW_RUNS_HISTORY when set, else the label on the
# pull request of the workflow event that started the job.
wants_runs_history() {
  if [[ -n "${PREVIEW_RUNS_HISTORY+set}" ]]; then
    [[ "$PREVIEW_RUNS_HISTORY" == 1 ]]
    return
  fi
  [[ -n "${GITHUB_EVENT_PATH:-}" && -f "$GITHUB_EVENT_PATH" ]] || return 1
  python3 -c 'import json, sys; e = json.load(open(sys.argv[1])); sys.exit(0 if any(l.get("name") == "preview-runs-history" for l in (e.get("pull_request") or {}).get("labels", [])) else 1)' "$GITHUB_EVENT_PATH"
}

# Adds the scripted model's container to the preview.
add_runs_history() {
  compose+=(-f docker-compose.preview-runs-history.yml)
  logged+=(runs-history)
}

# Adds to the organisation $1 each tester's guild, agent and runs, on the tester's scripted model. The
# seed runs in the orchestrator's container, on a copy that is no part of its image.
seed_runs_history() {
  local folder=scripts/preview/runs-history
  if ! {
    "${compose[@]}" exec -T orchestrator mkdir -p "/app/$folder" </dev/null &&
      "${compose[@]}" cp "$folder/fixture.mjs" "orchestrator:/app/$folder/fixture.mjs" &&
      "${compose[@]}" cp "$folder/seed.ts" "orchestrator:/app/$folder/seed.ts" &&
      "${compose[@]}" exec -T orchestrator node --import tsx "/app/$folder/seed.ts" "$1" </dev/null
  } >&2; then
    fail "the run history could not be seeded"
  fi
}

# Whether this preview carries the stale connector: PREVIEW_STALE_MCP when set, else the label on the
# pull request of the workflow event that started the job.
wants_stale_mcp() {
  if [[ -n "${PREVIEW_STALE_MCP+set}" ]]; then
    [[ "$PREVIEW_STALE_MCP" == 1 ]]
    return
  fi
  [[ -n "${GITHUB_EVENT_PATH:-}" && -f "$GITHUB_EVENT_PATH" ]] || return 1
  python3 -c 'import json, sys; e = json.load(open(sys.argv[1])); sys.exit(0 if any(l.get("name") == "preview-stale-mcp" for l in (e.get("pull_request") or {}).get("labels", [])) else 1)' "$GITHUB_EVENT_PATH"
}

# Adds the stale connector's container to the preview. The secret its logins' tokens are made from is
# this preview's own and is written to no file.
add_stale_mcp() {
  STALE_MCP_SECRET="$(python3 -c 'import secrets; print("stale_" + secrets.token_hex(16))')"
  export STALE_MCP_SECRET
  compose+=(-f docker-compose.preview-stale-mcp.yml)
  logged+=(stale-mcp)
}

# Adds each tester's bundle on the stale connector. The seed runs in the orchestrator's container, on
# a copy that is no part of its image, with the secret on stdin.
seed_stale_mcp() {
  local folder=scripts/preview/stale-mcp
  if ! {
    "${compose[@]}" exec -T orchestrator mkdir -p "/app/$folder" </dev/null &&
      "${compose[@]}" cp "$folder/fixture.mjs" "orchestrator:/app/$folder/fixture.mjs" &&
      "${compose[@]}" cp "$folder/seed.ts" "orchestrator:/app/$folder/seed.ts" &&
      printf '%s\n' "$STALE_MCP_SECRET" |
      "${compose[@]}" exec -T orchestrator node --import tsx "/app/$folder/seed.ts"
  } >&2; then
    fail "the stale connector could not be seeded"
  fi
}

up() {
  local routines_upgrade=""
  if wants_routines_upgrade; then routines_upgrade=1; fi
  for name in PREVIEW_PASSWORD PREVIEW_MODEL_KEY PREVIEW_MODEL; do
    [[ -n "${!name:-}" ]] || fail "$name is required"
  done
  local provider="${PREVIEW_MODEL%%/*}"
  [[ -n "$provider" && "$PREVIEW_MODEL" == "$provider"/?* ]] || fail "PREVIEW_MODEL must be a {provider}/{model} id"
  export PREVIEW_MODEL_KEY PREVIEW_MODEL
  local fake_mcp=""
  if wants_fake_mcp; then fake_mcp=1; fi
  local routines_chat=""
  if wants_routines_chat; then routines_chat=1; fi
  local instances_hold=""
  if wants_instances_hold; then instances_hold=1; fi
  local runs_history=""
  if wants_runs_history; then runs_history=1; fi
  local stale_mcp=""
  if wants_stale_mcp; then stale_mcp=1; fi
  local scripted_models=()
  if [[ -n "$fake_mcp" ]]; then scripted_models+=(preview-fake-mcp); fi
  if [[ -n "$routines_chat" ]]; then scripted_models+=(preview-routines-chat); fi
  if [[ -n "$instances_hold" ]]; then scripted_models+=(preview-instances-hold); fi
  if [[ -n "$runs_history" ]]; then scripted_models+=(preview-runs-history); fi
  if [[ ${#scripted_models[@]} -gt 1 ]]; then
    local named
    named="$(printf ' and %s' "${scripted_models[@]}")"
    fail "${named# and } each set the organisation's Local model provider: use one per preview"
  fi

  remove_preview
  trap remove_failed_preview EXIT
  mkdir -p "$tree"
  # A copy of the checkout as git sees it: tracked files and new ones, nothing ignored.
  (cd "$repo" && git ls-files -co --exclude-standard -z | tar --null -T - -cf - 2>/dev/null) | tar -xf - -C "$tree"
  cd "$tree"
  if [[ -n "$routines_chat" ]]; then add_routines_chat; fi
  if [[ -n "$instances_hold" ]]; then add_instances_hold; fi
  if [[ -n "$runs_history" ]]; then add_runs_history; fi
  if [[ -n "$stale_mcp" ]]; then add_stale_mcp; fi

  [[ -f .env ]] || ./setup.sh --env-only >/dev/null
  scripts/images.sh opensandbox >&2
  # Pulled, not built: building Chromium into the runtime takes longer than a preview lasts. Only
  # a machine starting needs it, so the preview comes up without it.
  if docker pull --quiet "$runtime_image" >/dev/null 2>"$state/pull.log"; then
    local sandbox_image
    sandbox_image="$(runtime_with_checkout_scripts)"
    set_env SANDBOX_IMAGE "$sandbox_image"
  else
    echo "preview: $runtime_image could not be pulled, so no agent machine can start: $(tail -n 1 "$state/pull.log")" >&2
    set_env SANDBOX_IMAGE "$runtime_image"
  fi
  set_env MAX_INSTANCES_PER_AGENT 2
  if [[ -n "$fake_mcp" ]]; then add_fake_mcp; fi

  local caddy_image
  caddy_image="$("${compose[@]}" config --format json | python3 -c 'import json, sys; print(json.load(sys.stdin)["services"]["caddy"]["image"])')"
  (umask 077 && printf '%s\n' "$PREVIEW_PASSWORD" | docker run --rm -i "$caddy_image" caddy hash-password >"$hash_file")
  [[ -s "$hash_file" ]] || fail "Caddy did not hash the password"

  # The orchestrator serves only loopback hosts and PUBLIC_BASE_URL's, and the tunnel forwards its
  # own hostname, so the tunnel comes up first and names the URL the orchestrator starts with.
  "${compose[@]}" up --detach cloudflared >"$state/up.log" 2>&1 || {
    cat "$state/up.log" >&2
    fail "the tunnel did not start"
  }
  local url=""
  for _ in $(seq 60); do
    url="$("${compose[@]}" logs cloudflared 2>/dev/null | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | grep -v '^https://api\.' | head -n 1 || true)"
    [[ -z "$url" ]] || break
    sleep 1
  done
  [[ -n "$url" ]] || fail "the cloudflared log named no trycloudflare.com URL within 60 seconds"
  set_env PUBLIC_BASE_URL "$url"

  "${compose[@]}" up --detach --wait --build --no-recreate >"$state/up.log" 2>&1 || {
    cat "$state/up.log" >&2
    fail "the stack did not come up healthy"
  }

  # Seeded over loopback, where compat-cookie mode makes the caller the operator.
  local org guild status
  org="$(curl -fsS "$base/api/orgs" | id_of)" || fail "the operator's organisation could not be read"
  status="$(python3 -c 'import json, os; print(json.dumps({"api_key": os.environ["PREVIEW_MODEL_KEY"], "models": [os.environ["PREVIEW_MODEL"]]}))' |
    curl -sS -o "$state/connect.json" -w '%{http_code}' -X PUT -H "Content-Type: application/json" --data-binary @- \
      "$base/api/orgs/$org/model-providers/$provider")"
  guild="$(curl -fsS -H "Content-Type: application/json" -d '{"name":"preview"}' "$base/api/guilds" | id_of)" ||
    fail "the preview guild could not be created"
  # A refused key leaves a preview to look at; only a run needs the model.
  if [[ "$status" != "200" ]]; then
    echo "preview: $provider refused the connection ($status: $(cat "$state/connect.json")), so the preview has no model and no agent" >&2
  else
    python3 -c 'import json, os; print(json.dumps({"model": os.environ["PREVIEW_MODEL"]}))' |
      curl -fsS -o /dev/null -X PUT -H "Content-Type: application/json" --data-binary @- "$base/api/orgs/$org/default-model" ||
      fail "$PREVIEW_MODEL could not be made the default model"
    python3 -c 'import json, os; print(json.dumps({"name": "preview", "config": {"model": os.environ["PREVIEW_MODEL"]}, "focus": "Tries the pull request this preview serves."}))' |
      curl -fsS -o /dev/null -H "Content-Type: application/json" --data-binary @- "$base/api/guilds/$guild/agents" ||
      fail "the preview agent could not be created"
    check_instance_room "$org" "$guild"
  fi

  if [[ -n "$fake_mcp" ]]; then seed_fake_mcp "$org" "$guild"; fi

  # Its agents and sessions run on the organisation's default model, which a refused key leaves unset.
  if [[ -n "$routines_upgrade" ]]; then
    if [[ "$status" == "200" ]]; then
      seed_routines_upgrade "$org"
    else
      echo "preview: without a model, the requests recorded before the routines rename are left out" >&2
    fi
  fi

  if [[ -n "$routines_chat" ]]; then seed_routines_chat "$org"; fi

  if [[ -n "$instances_hold" ]]; then seed_instances_hold "$org"; fi
  if [[ -n "$runs_history" ]]; then seed_runs_history "$org"; fi

  # After every seed over loopback: it adds users, and a request that names no user is then refused.
  if [[ -n "$stale_mcp" ]]; then seed_stale_mcp; fi

  # From outside: the tunnel's hostname can take a while to resolve.
  local code=""
  for _ in $(seq 90); do
    code="$(curl -sS -o /dev/null -w '%{http_code}' "$url/" 2>/dev/null || true)"
    [[ "$code" != "401" ]] || break
    sleep 1
  done
  [[ "$code" == "401" ]] || fail "$url answered $code without the password, not 401"
  local page
  page="$(credentials_config | curl -fsS --config - -H "Accept: text/html" "$url/")" || fail "$url refused the password"
  [[ "$page" == *'id="root"'* ]] || fail "$url does not serve the operator app"

  echo "$url"
}

down() {
  remove_preview
  [[ ! -e "$state" ]] || fail "$state could not be removed"
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  *)
    echo "usage: scripts/preview-stack.sh up|down" >&2
    exit 2
    ;;
esac
