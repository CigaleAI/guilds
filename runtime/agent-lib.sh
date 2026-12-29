# Shared by agent-browser-start, agent-browser-stop and agent-cli-start, which source it from /usr/local/lib/guilds.
# The orchestrator passes every port; nothing here derives one.
#
# GUILDS_RUN_ROOT and GUILDS_HOME_ROOT replace /run/guilds and /home, for the scripts' tests.

RUN_ROOT="${GUILDS_RUN_ROOT:-/run/guilds}"
HOME_ROOT="${GUILDS_HOME_ROOT:-/home}"

# An agent id, as the orchestrator names its home and run directory.
valid_agent() {
  [[ "${1:-}" =~ ^[A-Za-z0-9_-]{1,64}$ ]]
}

# A port above the privileged range.
valid_port() {
  [[ "${1:-}" =~ ^[0-9]{1,5}$ ]] && (( 10#$1 >= 1024 && 10#$1 <= 65535 ))
}

# An X display number.
valid_display() {
  [[ "${1:-}" =~ ^[0-9]{1,3}$ ]] && (( 10#$1 >= 1 && 10#$1 <= 999 ))
}

# Runs the command every tenth of a second until it succeeds, for at most the given tenths.
wait_until() {
  local tenths="$1"
  shift
  local _
  for _ in $(seq 1 "$tenths"); do
    if "$@"; then
      return 0
    fi
    sleep 0.1
  done
  return 1
}

# Whether the process group has a live process. A process that ended stays in its group until its
# parent reaps it, which the container's first process may never do for an orphan: `kill -0` still
# counts it, and ps marks it Z.
group_alive() {
  ps -A -o pgid= -o stat= \
    | awk -v pgid="$1" '$1 == pgid && $2 !~ /^Z/ { alive = 1 } END { exit !alive }'
}

group_gone() {
  ! group_alive "$1"
}

# Ends the process group whose leader's pid the file holds, then removes the file: TERM, two
# seconds, KILL, one second. Fails, and keeps the file, when the group is still alive.
end_group_in_file() {
  local pid_file="$1" pgid
  [ -s "$pid_file" ] || return 0
  pgid="$(cat "$pid_file")"
  kill -TERM -- "-$pgid" 2>/dev/null || true
  wait_until 20 group_gone "$pgid" || kill -KILL -- "-$pgid" 2>/dev/null || true
  if ! wait_until 10 group_gone "$pgid"; then
    echo "process group $pgid of $pid_file is still running" >&2
    return 1
  fi
  rm -f "$pid_file"
}
