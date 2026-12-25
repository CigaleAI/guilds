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

declare -gA PROC_PARENT=() PROC_GROUP=() PROC_SESSION=() PROC_START=() PROC_MARKS=()
# The marks of the unreadable processes found related to the agent, by pid and start time.
declare -gA RELATED_MARKS=()

# Reads every live process (zombies left out) for the agent whose home is given, into
# PROC_PARENT, PROC_GROUP, PROC_SESSION, PROC_START and PROC_MARKS by pid. An agent's processes
# are told by the environment they were started with, which nothing in them can change afterwards:
# every process the browser supervisor, the terminal or a harness command starts holds the entry
# GUILDS_AGENT_HOME=<home>, and the browser's also GUILDS_BROWSER_SUPERVISE=1. Each entry is
# compared whole, so one home never matches another it is a prefix of. PROC_MARKS holds,
# space-separated:
#   home        the agent's own entry
#   browser     GUILDS_BROWSER_SUPERVISE=1
#   other       another agent's home
#   unreadable  an environment this script may not read, of a process it could signal; the other
#               marks are then those of the processes it is related to (relate_unreadable)
# This script, its ancestors and its children are left out: a stop run from the agent's own
# terminal carries the agent's home. Fails when /proc does not show this script itself.
scan_processes() {
  local home_entry="GUILDS_AGENT_HOME=$1" stat line pid p entry marks
  local -a fields environ
  local -A ancestors=()
  PROC_PARENT=() PROC_GROUP=() PROC_SESSION=() PROC_START=() PROC_MARKS=()
  for stat in /proc/[0-9]*/stat; do
    { read -r line < "$stat"; } 2>/dev/null || continue
    pid="${stat:6:-5}"
    # After the command name: state, parent, process group, session; the start time is the 20th.
    read -ra fields <<< "${line##*) }"
    [ "${fields[0]}" != Z ] || continue
    PROC_PARENT[$pid]="${fields[1]}"
    PROC_GROUP[$pid]="${fields[2]}"
    PROC_SESSION[$pid]="${fields[3]}"
    PROC_START[$pid]="${fields[19]}"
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
        PROC_MARKS[$pid]="${RELATED_MARKS[$pid:${PROC_START[$pid]}]:- unreadable }"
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
  relate_unreadable
}

# Adds to the marks of every unreadable process those of the marked processes it is related to: its
# ancestors, and the processes of its process group and of its session. `browser` is added only
# from a process that is also marked `home`. An unreadable process is then
#   the agent's                  related to the agent only
#   another agent's, left alone  related to other agents only
#   ambiguous                    related to both: never signalled, and no stop is verified
#   unrelated, left alone        related to no marked process
# Its relatives may end before it does, so what is found related to the agent keeps its marks in
# later scans. Not found: a process of the agent that made itself unreadable, left its process group
# and session, and was re-parented to init before the first scan.
relate_unreadable() {
  local pid p mark related
  local -A owner=() group_owners=() session_owners=()
  for pid in "${!PROC_MARKS[@]}"; do
    owner[$pid]=""
    for mark in home other; do
      [[ "${PROC_MARKS[$pid]}" != *" $mark "* ]] || owner[$pid]+=" $mark "
    done
    if [[ "${PROC_MARKS[$pid]}" == *" home "* && "${PROC_MARKS[$pid]}" == *" browser "* ]]; then
      owner[$pid]+=" browser "
    fi
    group_owners[${PROC_GROUP[$pid]}]+="${owner[$pid]}"
    session_owners[${PROC_SESSION[$pid]}]+="${owner[$pid]}"
  done
  # Reported for every process group and session led from outside this pid namespace.
  group_owners[0]="" session_owners[0]=""
  for pid in "${!PROC_MARKS[@]}"; do
    [[ "${PROC_MARKS[$pid]}" == " unreadable "* ]] || continue
    related="${group_owners[${PROC_GROUP[$pid]}]}${session_owners[${PROC_SESSION[$pid]}]}"
    p="${PROC_PARENT[$pid]}"
    while [ -n "$p" ] && (( p > 1 )); do
      related+="${owner[$p]:-}"
      p="${PROC_PARENT[$p]:-}"
    done
    for mark in home browser other; do
      if [[ "$related" == *" $mark "* && "${PROC_MARKS[$pid]}" != *" $mark "* ]]; then
        PROC_MARKS[$pid]+="$mark "
      fi
    done
    if [[ "${PROC_MARKS[$pid]}" == *" home "* ]]; then
      RELATED_MARKS[$pid:${PROC_START[$pid]}]="${PROC_MARKS[$pid]}"
    fi
  done
}

# Whether the process is marked as the agent's, and with the scope `browser` as its browser's.
marked_in_scope() {
  local marks="${PROC_MARKS[$1]}" scope="$2"
  [[ "$marks" == *" home "* ]] && { [ "$scope" = any ] || [[ "$marks" == *" browser "* ]]; }
}

# Whether the process is unreadable and related both to the agent and to another one.
ambiguous() {
  local marks="${PROC_MARKS[$1]}"
  [[ "$marks" == " unreadable "* && "$marks" == *" home "* && "$marks" == *" other "* ]]
}

# Prints the pids scan_processes found for the agent: its browser's with `browser`, all of them
# with `any`, the ambiguous ones left out. A browser supervisor started by an earlier runtime
# holds GUILDS_BROWSER_SUPERVISE=1 but no home, which it exported to its children only; it counts
# as the agent's through them.
agent_pids() {
  local scope="$1" pid parent
  local -A found=()
  for pid in "${!PROC_MARKS[@]}"; do
    marked_in_scope "$pid" "$scope" && ! ambiguous "$pid" || continue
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

# Prints the ambiguous pids in the scope.
ambiguous_pids() {
  local scope="$1" pid
  for pid in "${!PROC_MARKS[@]}"; do
    if marked_in_scope "$pid" "$scope" && ambiguous "$pid"; then
      echo "$pid"
    fi
  done
}

# Sets AGENT_PIDS to the agent's live processes in the scope and AMBIGUOUS_PIDS to the ambiguous
# ones, and fails when there is any of either.
agent_gone() {
  local home="$1" scope="$2"
  AGENT_PIDS=() AMBIGUOUS_PIDS=()
  scan_processes "$home" || return 1
  mapfile -t AGENT_PIDS < <(agent_pids "$scope")
  mapfile -t AMBIGUOUS_PIDS < <(ambiguous_pids "$scope")
  [ "${#AGENT_PIDS[@]}" = 0 ] && [ "${#AMBIGUOUS_PIDS[@]}" = 0 ]
}

# Prints the process's command name, `?` for each character outside [A-Za-z0-9._-] and for a name
# that cannot be read.
safe_command_name() {
  local LC_ALL=C name
  name="$(cat "/proc/$1/comm" 2>/dev/null || true)"
  name="${name//[^A-Za-z0-9._-]/?}"
  echo "${name:-?}"
}

# Ends every process of the agent whose home is given, in the scope (`browser` or `any`), wherever
# it runs: TERM, two seconds, KILL, one second. Fails, naming what is left on stderr, when a
# process of the agent is still alive, or an ambiguous one is, which is never signalled. A process
# is named by its pid, marks and command name only: arguments and environments hold secrets, as the
# terminal's URL token.
stop_agent_processes() {
  local home="$1" scope="$2" pid claim
  agent_gone "$home" "$scope" && return 0
  kill -TERM "${AGENT_PIDS[@]}" 2>/dev/null || true
  wait_until 20 agent_gone "$home" "$scope" && return 0
  kill -KILL "${AGENT_PIDS[@]}" 2>/dev/null || true
  wait_until 10 agent_gone "$home" "$scope" && return 0
  if [ -z "${PROC_PARENT[$$]:-}" ]; then
    echo "cannot inspect /proc for ${home}" >&2
    return 1
  fi
  for pid in "${AGENT_PIDS[@]}" "${AMBIGUOUS_PIDS[@]}"; do
    claim="still running for ${home}"
    ! ambiguous "$pid" || claim="may be ${home}'s"
    echo "${claim}: ${pid}${PROC_MARKS[$pid]}$(safe_command_name "$pid")" >&2
  done
  return 1
}

# Whether the process is this agent's group leader as an earlier runtime started it, without the
# home in its environment: a terminal, which passed the home to `env` in its arguments, or a
# browser supervisor, which holds GUILDS_BROWSER_SUPERVISE=1 and runs agent-browser-start for the
# agent id.
earlier_runtime_leader() {
  local pid="$1" home="$2" i
  local -a argv
  { mapfile -d '' -t argv < "/proc/$pid/cmdline"; } 2>/dev/null || return 1
  for i in "${!argv[@]}"; do
    case "${PROC_MARKS[$pid]:-}" in
      "") [ "${argv[$i]}" != "GUILDS_AGENT_HOME=$home" ] || return 0 ;;
      " browser ")
        if [ "${argv[$i]##*/}" = agent-browser-start ] && [ "${argv[$((i + 1))]:-}" = "${home##*/}" ]; then
          return 0
        fi
        ;;
    esac
  done
  return 1
}

# Prints whose the process group is, from what the last scan_processes for the home found:
#   own        a member is marked `home`, or the leader is the agent's from an earlier runtime
#   other      a member is marked `other`, and none `home`
#   ambiguous  members are marked both, or one is this script or an ancestor of it, which the scan
#              leaves unmarked
#   none       nothing proves whose it is
group_owner() {
  local pgid="$1" home="$2" pid marks=""
  pid="$$"
  while [ -n "$pid" ] && (( pid > 0 )); do
    if [ "${PROC_GROUP[$pid]:-}" = "$pgid" ]; then
      echo ambiguous
      return 0
    fi
    pid="${PROC_PARENT[$pid]:-}"
  done
  for pid in "${!PROC_MARKS[@]}"; do
    [ "${PROC_GROUP[$pid]}" != "$pgid" ] || marks+="${PROC_MARKS[$pid]}"
  done
  if [[ "$marks" == *" home "* && "$marks" == *" other "* ]]; then
    echo ambiguous
  elif [[ "$marks" == *" other "* ]]; then
    echo other
  elif [[ "$marks" == *" home "* ]] || earlier_runtime_leader "$pgid" "$home"; then
    echo own
  else
    echo none
  fi
}

# Ends a process group of the agent whose home is given: TERM, two seconds, KILL, one second. A pid
# file may name a group that is not the agent's (its leader's pid reused), so a group is signalled
# only when group_owner proves it is the agent's. The group may have ended and its id been reused
# during the wait, so KILL needs proof again: a member that was in the group before TERM, by pid and
# start time, as the members that carry the home may end before one that cleared its environment, or
# group_owner's. A group that holds a process of another agent by then gets no KILL, whichever
# members remain. A group of another agent, or of none, is left alone. Fails when the group is still
# alive, when it may be the agent's, which is never signalled, when it holds a process of another
# agent before KILL, or when /proc does not tell.
stop_group() {
  local pgid="$1" home="$2" pid owner
  local -A members=()
  [[ "$pgid" =~ ^[0-9]+$ ]] && (( pgid > 1 )) || return 0
  group_alive "$pgid" || return 0
  scan_processes "$home" || return 1
  case "$(group_owner "$pgid" "$home")" in
    own) ;;
    other)
      echo "process group $pgid is another agent's" >&2
      return 0
      ;;
    none)
      echo "process group $pgid is not ${home}'s" >&2
      return 0
      ;;
    *)
      echo "process group $pgid may be ${home}'s" >&2
      return 1
      ;;
  esac
  for pid in "${!PROC_GROUP[@]}"; do
    [ "${PROC_GROUP[$pid]}" != "$pgid" ] || members[$pid:${PROC_START[$pid]}]=1
  done
  kill -TERM -- "-$pgid" 2>/dev/null || true
  wait_until 20 group_gone "$pgid" && return 0
  scan_processes "$home" || return 1
  owner="$(group_owner "$pgid" "$home")"
  if [ "$owner" = ambiguous ] || [ "$owner" = other ]; then
    echo "process group $pgid may be ${home}'s" >&2
    return 1
  fi
  for pid in "${!PROC_GROUP[@]}"; do
    if [ "${PROC_GROUP[$pid]}" = "$pgid" ] && [ -n "${members[$pid:${PROC_START[$pid]}]:-}" ]; then
      owner=own
    fi
  done
  [ "$owner" = own ] || return 0
  kill -KILL -- "-$pgid" 2>/dev/null || true
  wait_until 10 group_gone "$pgid"
}

# Ends the process group whose leader's pid the file holds, for the agent whose home is given,
# then removes the file if it still holds that pid: a start that ran meanwhile wrote its own
# supervisor's there, which stays. The file of a group that is not the agent's is removed too, and
# the group left alone. Fails, and keeps the file, when stop_group fails.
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
