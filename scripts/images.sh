#!/usr/bin/env bash
# Builds two images the core stack runs, locally: the OpenSandbox server, from its pinned commit
# with scripts/opensandbox-server.patch applied, and the agent runtime every machine runs, from
# runtime/. Compose builds the orchestrator.
#
#   scripts/images.sh [opensandbox] [runtime]    both when none is named
#   scripts/images.sh opensandbox-image          prints the OpenSandbox image's name
#   scripts/images.sh opensandbox-source <dir>   writes the patched OpenSandbox source into <dir>
#
# The OpenSandbox image is tagged by its commit and its patch's hash, and built once. The runtime
# image is rebuilt each time, from Docker's cache, so a change under runtime/ reaches the next
# machine.
set -euo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"
opensandbox_commit=473ff611d93670a149ce6600f27ed194b18cce89
opensandbox_patch="$repo/scripts/opensandbox-server.patch"
opensandbox_patch_hash="$(git hash-object --no-filters "$opensandbox_patch")"
opensandbox_image="guilds-opensandbox-server:${opensandbox_commit:0:8}-${opensandbox_patch_hash:0:8}"
runtime_image=agent-runtime:0.4

write_opensandbox_source() { # directory
  git init --quiet "$1"
  git -C "$1" remote add origin https://github.com/opensandbox-group/OpenSandbox.git
  git -C "$1" fetch --depth 1 origin "$opensandbox_commit"
  git -C "$1" checkout --quiet FETCH_HEAD
  git -C "$1" apply "$opensandbox_patch"
}

build_opensandbox() {
  if docker image inspect "$opensandbox_image" >/dev/null 2>&1; then
    return
  fi
  local tmp
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' RETURN
  write_opensandbox_source "$tmp"
  docker build --tag "$opensandbox_image" "$tmp/server"
}

build_runtime() {
  docker build --tag "$runtime_image" "$repo/runtime"
}

usage() {
  echo "usage: scripts/images.sh [opensandbox] [runtime] | opensandbox-image | opensandbox-source <dir>" >&2
  exit 2
}

case "${1:-}" in
  opensandbox-image)
    echo "$opensandbox_image"
    exit
    ;;
  opensandbox-source)
    [[ $# -eq 2 ]] || usage
    write_opensandbox_source "$2"
    exit
    ;;
esac

if [[ $# -eq 0 ]]; then
  set -- opensandbox runtime
fi
for image in "$@"; do
  case "$image" in
    opensandbox) build_opensandbox ;;
    runtime) build_runtime ;;
    *) usage ;;
  esac
done
