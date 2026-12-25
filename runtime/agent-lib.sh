# Shared by agent-browser-start, agent-cli-start, and agent-stop, which source it from
# /usr/local/lib/guilds. The orchestrator passes every port; nothing here derives one.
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

# Prints the path of an agent's lock, `browser` or `cli`, creating its directory. The locks live
# beside the run directories, not in them: a purge removes the run directory, and a start waiting
# on a lock inside it would hold a file the next start or stop no longer opens. An agent id has no
# dot, so `.locks` is no agent's run directory.
agent_lock() {
  local dir="${RUN_ROOT}/.locks"
  mkdir -p "$dir" && chmod 700 "$dir" && echo "${dir}/$1.$2"
}

# Whether any live process (not a zombie) belongs to the process group.
group_alive() {
  local pgid="$1" stat line
  local -a fields
  for stat in /proc/[0-9]*/stat; do
    read -r line < "$stat" 2>/dev/null || continue
    # After the command name: state, parent, process group.
    read -ra fields <<< "${line##*) }"
    if [ "${fields[0]}" != Z ] && [ "${fields[2]}" = "$pgid" ]; then
      return 0
    fi
  done
  return 1
}

group_gone() {
  ! group_alive "$1"
}

declare -gA PROC_PARENT=() PROC_GROUP=() PROC_MARKS=()

# Reads every live process (zombies left out) for the agent whose home is given, into
# PROC_PARENT, PROC_GROUP and PROC_MARKS by pid. An agent's processes are told by the environment
# they were started with, which nothing in them can change afterwards: every process the browser
# supervisor, the terminal or a harness command starts holds the entry GUILDS_AGENT_HOME=<home>,
# and the browser's also GUILDS_BROWSER_SUPERVISE=1. Each entry is compared whole, so one home
# never matches another it is a prefix of. PROC_MARKS holds, space-separated:
#   home        the agent's own entry
#   browser     GUILDS_BROWSER_SUPERVISE=1
#   other       another agent's home
#   unreadable  an environment this script may not read, of a process it could signal
# This script, its ancestors and its children are left out: a stop run from the agent's own
# terminal carries the agent's home. Fails when /proc does not show this script itself.
scan_processes() {
  local home_entry="GUILDS_AGENT_HOME=$1" stat line pid p entry marks
  local -a fields environ
  local -A ancestors=()
  PROC_PARENT=() PROC_GROUP=() PROC_MARKS=()
  for stat in /proc/[0-9]*/stat; do
    { read -r line < "$stat"; } 2>/dev/null || continue
    pid="${stat:6:-5}"
    # After the command name: state, parent, process group.
    read -ra fields <<< "${line##*) }"
    [ "${fields[0]}" != Z ] || continue
    PROC_PARENT[$pid]="${fields[1]}"
    PROC_GROUP[$pid]="${fields[2]}"
  done
  [ -n "${PROC_PARENT[$$]:-}" ] || return 1
  p="${PROC_PARENT[$$]}"
  while [ -n "$p" ] && (( p > 0 )); do
    ancestors[$p]=1
    p="${PROC_PARENT[$p]:-}"
  done
  for pid in "${!PROC_PARENT[@]}"; do
    [ -z "${ancestors[$pid]:-}" ] || continue
    p="$pid"
    while [ -n "$p" ] && (( p > 1 )) && [ "$p" != "$$" ]; do
      p="${PROC_PARENT[$p]:-}"
    done
    [ "$p" != "$$" ] || continue
    if ! { mapfile -d '' -t environ < "/proc/$pid/environ"; } 2>/dev/null; then
      # Gone since, or another user's that this script could not signal either.
      if [ -e "/proc/$pid" ] && kill -0 "$pid" 2>/dev/null; then
        PROC_MARKS[$pid]=" unreadable "
      fi
      continue
    fi
    marks=" "
    for entry in "${environ[@]}"; do
      if [ "$entry" = "$home_entry" ]; then
        marks+="home "
      elif [ "$entry" = GUILDS_BROWSER_SUPERVISE=1 ]; then
        marks+="browser "
      elif [[ "$entry" == GUILDS_AGENT_HOME=* ]]; then
        marks+="other "
      fi
    done
    [ "$marks" = " " ] || PROC_MARKS[$pid]="$marks"
  done
}

# Prints the pids scan_processes found for the agent: its browser's with `browser`, all of them
# with `any`. A browser supervisor started by an earlier runtime holds GUILDS_BROWSER_SUPERVISE=1
# but no home, which it exported to its children only; it counts as the agent's through them.
agent_pids() {
  local scope="$1" pid parent
  local -A found=()
  for pid in "${!PROC_MARKS[@]}"; do
    [[ "${PROC_MARKS[$pid]}" == *" home "* ]] || continue
    [ "$scope" = any ] || [[ "${PROC_MARKS[$pid]}" == *" browser "* ]] || continue
    found[$pid]=1
    parent="${PROC_PARENT[$pid]}"
    if [ "${PROC_MARKS[$parent]:-}" = " browser " ]; then
      found[$parent]=1
    fi
  done
  for pid in "${!found[@]}"; do
    echo "$pid"
  done
}

# Prints the pids scan_processes could not classify.
unreadable_pids() {
  local pid
  for pid in "${!PROC_MARKS[@]}"; do
    [ "${PROC_MARKS[$pid]}" != " unreadable " ] || echo "$pid"
  done
}

# Sets AGENT_PIDS to the agent's live processes in the scope, and fails when there is any or when
# a process cannot be classified.
agent_gone() {
  local home="$1" scope="$2"
  AGENT_PIDS=()
  scan_processes "$home" || return 1
  mapfile -t AGENT_PIDS < <(agent_pids "$scope"; unreadable_pids)
  [ "${#AGENT_PIDS[@]}" = 0 ]
}

# Ends every process of the agent whose home is given, in the scope (`browser` or `any`), wherever
# it runs: TERM, two seconds, KILL, one second. Fails, naming what is left on stderr, when a
# process of the agent is still alive, or one may be because it cannot be classified.
stop_agent_processes() {
  local home="$1" scope="$2" pid cmdline
  agent_gone "$home" "$scope" && return 0
  kill -TERM "${AGENT_PIDS[@]}" 2>/dev/null || true
  wait_until 20 agent_gone "$home" "$scope" && return 0
  kill -KILL "${AGENT_PIDS[@]}" 2>/dev/null || true
  wait_until 10 agent_gone "$home" "$scope" && return 0
  if [ -z "${PROC_PARENT[$$]:-}" ]; then
    echo "cannot inspect /proc for ${home}" >&2
    return 1
  fi
  for pid in "${AGENT_PIDS[@]}"; do
    cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
    echo "still running for ${home}: ${pid}${PROC_MARKS[$pid]}${cmdline}" >&2
  done
  return 1
}

# Ends a process group: TERM, two seconds, KILL, one second. Fails when it is still alive. A group
# in which a process holds another agent's home is not the agent's, whatever pid file names it
# (its leader's pid reused), and is left alone.
stop_group() {
  local pgid="$1" home="$2" pid
  [[ "$pgid" =~ ^[0-9]+$ ]] && (( pgid > 1 )) || return 0
  group_alive "$pgid" || return 0
  scan_processes "$home" || return 1
  for pid in "${!PROC_MARKS[@]}"; do
    if [ "${PROC_GROUP[$pid]}" = "$pgid" ] && [[ "${PROC_MARKS[$pid]}" == *" other "* ]]; then
      echo "process group $pgid is another agent's" >&2
      return 0
    fi
  done
  kill -TERM -- "-$pgid" 2>/dev/null || true
  wait_until 20 group_gone "$pgid" && return 0
  kill -KILL -- "-$pgid" 2>/dev/null || true
  wait_until 10 group_gone "$pgid"
}

# Ends the process group whose leader's pid the file holds, for the agent whose home is given,
# then removes the file if it still holds that pid: a start that ran meanwhile wrote its own
# supervisor's there, which stays. Fails, and keeps the file, when the group is still alive.
stop_group_file() {
  local pid_file="$1" home="$2" pid
  [ -s "$pid_file" ] || return 0
  pid="$(cat "$pid_file")"
  if stop_group "$pid" "$home"; then
    if [ "$(cat "$pid_file" 2>/dev/null)" = "$pid" ]; then
      rm -f "$pid_file"
    fi
    return 0
  fi
  echo "still running: $pid_file" >&2
  return 1
}
