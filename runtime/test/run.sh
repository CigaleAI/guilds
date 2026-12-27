#!/usr/bin/env bash
# Tests of agent-browser-start, agent-cli-start and agent-stop, run as any user without Docker: the scripts run from
# a scratch directory laid out as on the runtime image, with /run/guilds and /home moved into it
# (GUILDS_RUN_ROOT, GUILDS_HOME_ROOT) and the display, noVNC, relay, Chrome and ttyd replaced by
# the programs in stubs/. Prints PASS, FAIL or SKIP for each case; exits 1 when any fails.
#
#   runtime/test/run.sh                         tests runtime/
#   RUNTIME_DIR=<dir> runtime/test/run.sh       tests the scripts in <dir>
#   WEBSOCKIFY_UNDER_TEST=<path> runtime/test/run.sh
#                                               tests <path> as guilds-websockify in novnc_files_close
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd -P)"
runtime="${RUNTIME_DIR:-$here/..}"
work="$(mktemp -d "${TMPDIR:-/tmp}/guilds-runtime-test.XXXXXX")"
bin="$work/bin"
mkdir -p "$bin" "$work/lib/guilds" "$work/run" "$work/home" "$work/x11" "$work/stubs"
cp "$runtime/agent-browser-start" "$runtime/agent-cli-start" "$runtime/agent-stop" "$bin/"
cp "$runtime/agent-lib.sh" "$work/lib/guilds/"

# Every process the tests start carries GUILDS_TEST_RUN, by which the cleanup finds it, and none
# the markers of the agent whose terminal may run the tests.
unset GUILDS_AGENT_HOME GUILDS_BROWSER_SUPERVISE
export GUILDS_TEST_RUN="$work"
export GUILDS_RUN_ROOT="$work/run" GUILDS_HOME_ROOT="$work/home" GUILDS_X11_UNIX="$work/x11"
export GUILDS_LOCALE_SCRIPT="$here/stubs/guilds-locale" STUB_STATE="$work/stubs"
export PATH="$here/stubs:$PATH"
# Ports of one case: base + 10 * case + 0..3; a random base keeps runs side by side apart
# while staying below Linux's default ephemeral range (32768-60999) so client probes do not collide.
base=$((20000 + RANDOM % 1200 * 10))

# Whether the process exists and is not a zombie.
alive() {
  local line
  { read -r line < "/proc/$1/stat"; } 2>/dev/null || return 1
  line="${line##*) }"
  [ "${line:0:1}" != Z ]
}

# The live processes whose environment holds exactly the entry.
pids_with() {
  local file pid
  while read -r file; do
    pid="${file:6:-8}"
    if alive "$pid"; then echo "$pid"; fi
  done < <(grep -lzxF -- "$1" /proc/[0-9]*/environ 2>/dev/null)
}

kill_test_processes() {
  local -a pids
  mapfile -t pids < <(pids_with "GUILDS_TEST_RUN=$work")
  [ "${#pids[@]}" = 0 ] || kill -KILL "${pids[@]}" 2>/dev/null
  wait 2>/dev/null
}

cleanup() {
  kill_test_processes
  rm -rf "$work"
}
trap cleanup EXIT

home_of() { echo "$work/home/$1"; }
run_dir_of() { echo "$work/run/$1"; }

# Starts the agent's browser on the ports of case number $2.
start_browser() {
  local port=$((base + 10 * $2))
  timeout 90 "$bin/agent-browser-start" "$1" $((900 + $2)) "$port" $((port + 1)) $((port + 2)) $((port + 3)) en-US
}

agent_stop() {
  timeout 90 "$bin/agent-stop" "$@"
}

# The browser supervisors of the agent: group leaders running agent-browser-start with the
# browser's marker.
supervisors() {
  local pid
  local -a argv
  for pid in $(pids_with GUILDS_BROWSER_SUPERVISE=1); do
    { mapfile -d '' -t argv < "/proc/$pid/cmdline"; } 2>/dev/null || continue
    [[ "${argv[1]:-}" == */agent-browser-start && "${argv[2]:-}" == "$1" ]] || continue
    [ "$(leader_of "$pid")" != "$pid" ] || echo "$pid"
  done
}

leader_of() {
  local line
  local -a fields
  { read -r line < "/proc/$1/stat"; } 2>/dev/null || return 0
  read -ra fields <<< "${line##*) }"
  echo "${fields[2]}"
}

# Whether every live supervisor of the agent is the one its pid file names.
supervisors_named() {
  local pid named
  named="$(cat "$(run_dir_of "$1")/browser.pid" 2>/dev/null)"
  for pid in $(supervisors "$1"); do
    [ "$pid" = "$named" ] || return 1
  done
}

nothing_of() {
  [ -z "$(pids_with "GUILDS_AGENT_HOME=$(home_of "$1")")" ] && [ -z "$(supervisors "$1")" ]
}

port_answers() {
  timeout 1 bash -c 'exec 3<>"/dev/tcp/127.0.0.1/$1"' _ "$1" 2>/dev/null
}

case_failed=0
expect() {
  local what="$1"
  shift
  if ! "$@"; then
    echo "  not true: $what"
    case_failed=1
  fi
}

# Whether the stop's output ($1) is exactly the proof line ($2) and its status ($3) 0.
verified() {
  [ "$1" = "$2" ] && [ "$3" = 0 ]
}

# a. A stop of a live browser and a start, a few hundredths of a second apart, twenty times: no
# supervisor outlives its pid file, and a purge then leaves nothing of the agent.
case_stop_overlaps_restart() {
  local id=race i mode stop start out status
  for i in $(seq 20); do
    mode=browser
    (( i % 2 )) || mode=purge
    start_browser "$id" 1 >/dev/null 2>&1
    agent_stop "$id" "$mode" >/dev/null 2>&1 &
    stop=$!
    sleep "0.0$((i % 10))"
    start_browser "$id" 1 >/dev/null 2>&1 &
    start=$!
    wait "$stop" "$start"
  done
  expect "every live supervisor is the one its pid file names" supervisors_named "$id"
  out="$(agent_stop "$id" purge)"
  status=$?
  expect "the purge is verified" verified "$out" "verified purge $id" "$status"
  expect "nothing of $id survives the purge" nothing_of "$id"
}

# b. Processes no pid file names, as an earlier runtime's orphaned supervisor left them, end with a
# purge: one started with both markers, and a supervisor holding only GUILDS_BROWSER_SUPERVISE=1
# that exported the home to its children.
case_orphan_purge() {
  local id=orphan home out status orphan legacy
  home="$(home_of "$id")"
  env "GUILDS_AGENT_HOME=$home" GUILDS_BROWSER_SUPERVISE=1 setsid sleep 300 &
  orphan=$!
  GUILDS_BROWSER_SUPERVISE=1 setsid bash -c 'export GUILDS_AGENT_HOME="$1"; while :; do sleep 300; done' _ "$home" &
  legacy=$!
  sleep 0.3
  out="$(agent_stop "$id" purge)"
  status=$?
  expect "the purge is verified" verified "$out" "verified purge $id" "$status"
  expect "the orphan is gone" eval "! alive $orphan"
  expect "the earlier runtime's supervisor is gone" eval "! alive $legacy"
  expect "nothing of $id survives the purge" nothing_of "$id"
}

# c. A purge of `a` leaves `ab` and `a-b`, whose homes `/home/a` is a prefix of or close to, even
# when a's pid file names one of their process groups.
case_siblings_untouched() {
  local out status own ab a_b
  env "GUILDS_AGENT_HOME=$(home_of a)" GUILDS_BROWSER_SUPERVISE=1 setsid sleep 300 &
  own=$!
  env "GUILDS_AGENT_HOME=$(home_of ab)" GUILDS_BROWSER_SUPERVISE=1 setsid sleep 300 &
  ab=$!
  env "GUILDS_AGENT_HOME=$(home_of a-b)" GUILDS_BROWSER_SUPERVISE=1 setsid sleep 300 &
  a_b=$!
  mkdir -p "$(run_dir_of a)"
  echo "$ab" > "$(run_dir_of a)/browser.pid"
  sleep 0.2
  out="$(agent_stop a purge)"
  status=$?
  expect "the purge is verified" verified "$out" "verified purge a" "$status"
  expect "a's process is gone" eval "! alive $own"
  expect "ab's process is alive" alive "$ab"
  expect "a-b's process is alive" alive "$a_b"
}

# d. A process of the agent that comes back after every kill: the purge fails, proves nothing, and
# keeps the run directory.
case_fail_closed() {
  local id=stubborn out status respawner run_dir
  run_dir="$(run_dir_of "$id")"
  mkdir -p "$run_dir"
  touch "$run_dir/browser.log"
  setsid bash -c 'while :; do env "GUILDS_AGENT_HOME=$1" sleep 300; done' _ "$(home_of "$id")" &
  respawner=$!
  sleep 0.2
  out="$(agent_stop "$id" purge 2>"$work/fail-closed.err")"
  status=$?
  kill -KILL "$respawner"
  expect "the purge fails" test "$status" = 1
  expect "the purge prints no proof" test -z "$out"
  expect "the purge names what is left" grep -q "still running" "$work/fail-closed.err"
  expect "the run directory stays" test -e "$run_dir/browser.log"
}

# e. A start that writes its supervisor's pid while the stop waits for the old group: the stop
# leaves the new pid file.
case_successor_pid_kept() {
  local id=successor out status successor old pid_file
  pid_file="$(run_dir_of "$id")/browser.pid"
  mkdir -p "${pid_file%/*}"
  setsid sleep 300 &
  successor=$!
  env "GUILDS_AGENT_HOME=$(home_of "$id")" \
    setsid bash -c 'trap "echo $1 > $2; exit 0" TERM; while :; do sleep 0.1; done' _ "$successor" "$pid_file" &
  old=$!
  echo "$old" > "$pid_file"
  sleep 0.2
  out="$(agent_stop "$id" browser)"
  status=$?
  expect "the stop is verified" verified "$out" "verified browser $id" "$status"
  expect "the old group is gone" eval "! alive $old"
  expect "the pid file names the successor" test "$(cat "$pid_file" 2>/dev/null)" = "$successor"
}

# f. noVNC, DevTools and the relay answer but the display does not: the browser is not ready and a
# start replaces the group. The display then dies: the supervisor exits, and a start brings the
# browser back.
case_dead_display() {
  local id=display n=6 port home pid_file fake supervisor out status
  port=$((base + 10 * n))
  home="$(home_of "$id")"
  pid_file="$(run_dir_of "$id")/browser.pid"
  mkdir -p "${pid_file%/*}"
  env "GUILDS_AGENT_HOME=$home" GUILDS_BROWSER_SUPERVISE=1 setsid bash -c '
    for port in "$@"; do python3 "'"$here"'/stubs/serve.py" "$port" & done
    wait' _ $((port + 1)) $((port + 2)) $((port + 3)) &
  fake=$!
  echo "$fake" > "$pid_file"
  wait_for port_answers $((port + 1)) && wait_for port_answers $((port + 2)) && wait_for port_answers $((port + 3))
  out="$(start_browser "$id" "$n" 2>&1)"
  status=$?
  expect "the start succeeds" test "$status" = 0
  expect "the start replaces the group" eval "! alive $fake"
  supervisor="$(cat "$pid_file" 2>/dev/null)"
  expect "the pid file names a new supervisor" test -n "$supervisor" -a "$supervisor" != "$fake"
  expect "the display answers" port_answers "$port"
  kill -KILL "$(cat "$work/stubs/Xtigervnc.$port" 2>/dev/null)" 2>/dev/null
  expect "the supervisor exits when the display dies" wait_for eval "! alive $supervisor"
  expect "noVNC goes with it" wait_for eval "! port_answers $((port + 3))"
  out="$(start_browser "$id" "$n" 2>&1)"
  status=$?
  expect "a start brings the browser back" test "$status" = 0
  expect "the display answers again" port_answers "$port"
}

# g. A start during a purge waits for it and starts afterwards, on the lock the purge keeps.
case_lock_survives_purge() {
  local id=locked n=7 run_dir pid_file slow purge_status start_status
  run_dir="$(run_dir_of "$id")"
  pid_file="$run_dir/browser.pid"
  mkdir -p "$run_dir"
  # A browser group that takes a second and a half to end.
  env "GUILDS_AGENT_HOME=$(home_of "$id")" GUILDS_BROWSER_SUPERVISE=1 \
    setsid bash -c 'trap "sleep 1.5; exit 0" TERM; while :; do sleep 0.1; done' &
  slow=$!
  echo "$slow" > "$pid_file"
  sleep 0.2
  { agent_stop "$id" purge > "$work/purge.out"; echo $? > "$work/purge.status"; } &
  sleep 0.3
  { start_browser "$id" "$n" >/dev/null 2>&1; echo $? > "$work/start.status"; } &
  wait
  purge_status="$(cat "$work/purge.status")"
  start_status="$(cat "$work/start.status")"
  expect "the purge is verified" verified "$(cat "$work/purge.out")" "verified purge $id" "$purge_status"
  expect "the browser lock is kept" test -e "$work/run/.locks/$id.browser"
  expect "the terminal lock is kept" test -e "$work/run/.locks/$id.cli"
  expect "the start succeeds" test "$start_status" = 0
  expect "the start's supervisor is alive" test -n "$(supervisors "$id")"
  expect "every live supervisor is the one its pid file names" supervisors_named "$id"
}

# Runs until killed, with TERM ignored and then PR_SET_DUMPABLE 0, which makes its environment
# unreadable. The cleanup cannot find it by its environment, so each case kills its own.
nondumpable='import ctypes, signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
ctypes.CDLL(None).prctl(4, 0, 0, 0, 0)
time.sleep(300)'

# h. An unreadable process related to no agent: the purge ends the agent's own process, leaves that
# one alive, and is verified.
case_unreadable_bystander() {
  local id=bystander out status own bystander
  if [ "$(id -u)" = 0 ]; then
    case_skipped="run as root, which may read every environment"
    return
  fi
  env "GUILDS_AGENT_HOME=$(home_of "$id")" setsid sleep 300 &
  own=$!
  setsid python3 -c "$nondumpable" &
  bystander=$!
  expect "the bystander's environment is unreadable" wait_for environ_unreadable "$bystander"
  out="$(agent_stop "$id" purge)"
  status=$?
  expect "the purge is verified" verified "$out" "verified purge $id" "$status"
  expect "the agent's process is gone" eval "! alive $own"
  expect "the bystander is alive" alive "$bystander"
  kill -KILL "$bystander" 2>/dev/null
}

# i. An unreadable child of the agent's process, which outlives its parent by ignoring TERM: the
# purge ends both and is verified.
case_unreadable_child() {
  local id=child out status parent child
  if [ "$(id -u)" = 0 ]; then
    case_skipped="run as root, which may read every environment"
    return
  fi
  env "GUILDS_AGENT_HOME=$(home_of "$id")" setsid bash -c 'python3 -c "$1" & echo $! > "$2"; wait' \
    _ "$nondumpable" "$work/child.pid" &
  parent=$!
  wait_for test -s "$work/child.pid"
  child="$(cat "$work/child.pid")"
  expect "the child's environment is unreadable" wait_for environ_unreadable "$child"
  out="$(agent_stop "$id" purge)"
  status=$?
  expect "the purge is verified" verified "$out" "verified purge $id" "$status"
  expect "the parent is gone" eval "! alive $parent"
  expect "the child is gone" eval "! alive $child"
  kill -KILL "$child" 2>/dev/null
}

# j. A stale pid file naming a process group of no agent: the purge is verified and never signals it.
case_unrelated_group() {
  local id=unrelated out status run_dir group record="$work/unrelated.term"
  run_dir="$(run_dir_of "$id")"
  mkdir -p "$run_dir"
  setsid bash -c 'trap "echo TERM >> $1" TERM; while :; do sleep 0.1; done' _ "$record" &
  group=$!
  echo "$group" > "$run_dir/browser.pid"
  sleep 0.2
  out="$(agent_stop "$id" purge)"
  status=$?
  expect "the purge is verified" verified "$out" "verified purge $id" "$status"
  expect "the group is alive" alive "$group"
  sleep 0.2
  expect "the group received no TERM" test ! -e "$record"
  kill -KILL -- "-$group" 2>/dev/null
}

# k. A stale pid file naming an unreadable process group related to no agent: the purge is verified
# and never signals it.
case_unreadable_group() {
  local id=unreadable out status run_dir group record="$work/unreadable.term"
  if [ "$(id -u)" = 0 ]; then
    case_skipped="run as root, which may read every environment"
    return
  fi
  run_dir="$(run_dir_of "$id")"
  mkdir -p "$run_dir"
  setsid python3 -c 'import ctypes, signal, sys, time
signal.signal(signal.SIGTERM, lambda *_: open(sys.argv[1], "a").write("TERM\n"))
ctypes.CDLL(None).prctl(4, 0, 0, 0, 0)
time.sleep(300)' "$record" &
  group=$!
  echo "$group" > "$run_dir/browser.pid"
  expect "the group's environment is unreadable" wait_for environ_unreadable "$group"
  out="$(agent_stop "$id" purge)"
  status=$?
  expect "the purge is verified" verified "$out" "verified purge $id" "$status"
  expect "the group is alive" alive "$group"
  sleep 0.2
  expect "the group received no TERM" test ! -e "$record"
  kill -KILL "$group" 2>/dev/null
}

# l. A pid file naming a process group that holds a process of another agent and one of this agent:
# the purge fails, keeps the pid file, and never signals the other agent's process.
case_ambiguous_group() {
  local id=mixed out status pid_file group record="$work/mixed.term"
  pid_file="$(run_dir_of "$id")/browser.pid"
  mkdir -p "${pid_file%/*}"
  env "GUILDS_AGENT_HOME=$(home_of mixed-other)" setsid bash -c '
    trap "echo TERM >> $1" TERM
    env "GUILDS_AGENT_HOME=$2" sleep 300 &
    while :; do sleep 0.1; done' _ "$record" "$(home_of "$id")" &
  group=$!
  echo "$group" > "$pid_file"
  sleep 0.2
  out="$(agent_stop "$id" purge 2>"$work/ambiguous-group.err")"
  status=$?
  expect "the purge fails" test "$status" = 1
  expect "the purge prints no proof" test -z "$out"
  expect "the purge says whose the group may be" \
    grep -qxF "process group $group may be $(home_of "$id")'s" "$work/ambiguous-group.err"
  expect "the pid file stays" test "$(cat "$pid_file" 2>/dev/null)" = "$group"
  expect "the other agent's process is alive" alive "$group"
  sleep 0.2
  expect "the other agent's process received no TERM" test ! -e "$record"
  kill -KILL -- "-$group" 2>/dev/null
}

# m. An earlier runtime's terminal, which holds the home in its arguments only, ends with the purge
# when the pid file names it.
case_earlier_terminal() {
  local id=earlier-terminal home out status run_dir terminal record="$work/earlier-terminal.term"
  home="$(home_of "$id")"
  run_dir="$(run_dir_of "$id")"
  mkdir -p "$run_dir"
  TERM_RECORD="$record" setsid bash -c 'trap "echo TERM >> $TERM_RECORD; exit 0" TERM; while :; do sleep 0.1; done' \
    ttyd --port 1 env "HOME=$home" "GUILDS_AGENT_HOME=$home" bash &
  terminal=$!
  echo "$terminal" > "$run_dir/cli.pid"
  sleep 0.2
  out="$(agent_stop "$id" purge)"
  status=$?
  expect "the purge is verified" verified "$out" "verified purge $id" "$status"
  expect "the terminal received TERM" test -s "$record"
  expect "the terminal is gone" eval "! alive $terminal"
  kill -KILL -- "-$terminal" 2>/dev/null
}

# n. An earlier runtime's browser supervisor with no child that holds the home ends with the purge
# when the pid file names it.
case_earlier_supervisor() {
  local id=earlier-supervisor out status run_dir supervisor
  run_dir="$(run_dir_of "$id")"
  mkdir -p "$run_dir"
  GUILDS_BROWSER_SUPERVISE=1 setsid bash -c 'while :; do sleep 0.1; done' "$bin/agent-browser-start" "$id" &
  supervisor=$!
  echo "$supervisor" > "$run_dir/browser.pid"
  sleep 0.2
  out="$(agent_stop "$id" purge)"
  status=$?
  expect "the purge is verified" verified "$out" "verified purge $id" "$status"
  expect "the supervisor is gone" eval "! alive $supervisor"
  kill -KILL -- "-$supervisor" 2>/dev/null
}

# o. A process of the agent that comes back after every kill with a secret in its arguments: the
# failed purge names it by pid, marks and command name, without the secret.
case_arguments_not_logged() {
  local id=secret home out status respawner err="$work/arguments.err"
  home="$(home_of "$id")"
  setsid bash -c 'while :; do
    env "GUILDS_AGENT_HOME=$1" bash -c "while :; do sleep 300; done" x --base-path /t/SECRETTOKEN123
  done' _ "$home" &
  respawner=$!
  sleep 0.2
  out="$(agent_stop "$id" purge 2>"$err")"
  status=$?
  kill -KILL -- "-$respawner" 2>/dev/null
  expect "the purge fails" test "$status" = 1
  expect "the purge prints no proof" test -z "$out"
  expect "the purge names the process" grep -qE "^still running for $home: [0-9]+ home bash$" "$err"
  expect "the purge does not print the secret" eval "! grep -q SECRETTOKEN123 '$err'"
}

# p. A process group whose leader, started with the home, ends on TERM, and whose other member
# cleared its environment and ignores TERM: the purge ends that member and is verified.
case_cleared_environment_member() {
  local id=cleared out status run_dir leader member
  run_dir="$(run_dir_of "$id")"
  mkdir -p "$run_dir"
  env "GUILDS_AGENT_HOME=$(home_of "$id")" setsid bash -c '
    trap "exit 0" TERM
    env -i bash -c "trap \"\" TERM; echo \$\$ > \"\$1\"; while :; do sleep 0.1; done" _ "$1" &
    while :; do sleep 0.1; done' _ "$work/cleared.pid" &
  leader=$!
  echo "$leader" > "$run_dir/browser.pid"
  expect "the member is started" wait_for test -s "$work/cleared.pid"
  member="$(cat "$work/cleared.pid")"
  expect "the member is in the leader's group" test "$(leader_of "$member")" = "$leader"
  out="$(agent_stop "$id" purge)"
  status=$?
  expect "the purge is verified" verified "$out" "verified purge $id" "$status"
  expect "the leader is gone" eval "! alive $leader"
  expect "the member is gone" eval "! alive $member"
  # The cleanup cannot find it by its environment.
  kill -KILL "$member" 2>/dev/null
}

# q. A process group whose leader, started with the home, ignores TERM and starts a process of
# another agent in the group on TERM: the purge fails, keeps the pid file, and does not kill the
# other agent's process.
case_other_agent_joins_group() {
  local id=joined out status pid_file leader other
  pid_file="$(run_dir_of "$id")/browser.pid"
  mkdir -p "${pid_file%/*}"
  env "GUILDS_AGENT_HOME=$(home_of "$id")" setsid bash -c '
    start_other() {
      [ ! -e "$2" ] || return 0
      env "GUILDS_AGENT_HOME=$1" sleep 300 &
      echo $! > "$2"
    }
    trap "start_other \"\$1\" \"\$2\"" TERM
    while :; do sleep 0.1; done' _ "$(home_of joined-other)" "$work/joined.pid" &
  leader=$!
  echo "$leader" > "$pid_file"
  sleep 0.2
  out="$(agent_stop "$id" purge 2>"$work/joined.err")"
  status=$?
  other="$(cat "$work/joined.pid" 2>/dev/null)"
  expect "the purge fails" test "$status" = 1
  expect "the purge prints no proof" test -z "$out"
  expect "the purge says whose the group may be" \
    grep -qxF "process group $leader may be $(home_of "$id")'s" "$work/joined.err"
  expect "the pid file stays" test "$(cat "$pid_file" 2>/dev/null)" = "$leader"
  expect "the other agent's process is in the group" test "$(leader_of "$other")" = "$leader"
  expect "the other agent's process is alive" alive "$other"
  kill -KILL -- "-$leader" 2>/dev/null
}

# r. A terminal that fails to start, with an earlier start's token in its log: the start fails and
# prints the log with every token masked.
case_terminal_tokens_masked() {
  local id=masked port=$((base + 80)) run_dir status err="$work/masked.err"
  run_dir="$(run_dir_of "$id")"
  mkdir -p "$run_dir"
  echo "ttyd --base-path /t/0123abcdef" > "$run_dir/cli.log"
  timeout 30 "$bin/agent-cli-start" "$id" "$port" $((port + 1)) $((port + 2)) >/dev/null 2>"$err"
  status=$?
  expect "the start fails" test "$status" = 1
  expect "the log holds this start's token" grep -qE '/t/[0-9a-f]{48}' "$run_dir/cli.log"
  expect "both starts' tokens are masked" test "$(grep -cF '/t/<token>' "$err")" = 2
  expect "no token of this start is printed" eval "! grep -qE '[0-9A-Fa-f]{48}' '$err'"
  expect "no token of the earlier start is printed" eval "! grep -qF 0123abcdef '$err'"
}

# s. Repeated starts of a live browser: each prints the same ports, none connects to the display's
# RFB port, and the display runs without TigerVNC's blacklist.
case_display_not_probed() {
  local id=unprobed n=9 port first out status i
  local -a argv=()
  port=$((base + 10 * n))
  first="$(start_browser "$id" "$n")"
  status=$?
  expect "the start succeeds" test "$status" = 0
  expect "the start prints the ports" test "$first" = "novnc=$((port + 3)) cdp=$((port + 1))"
  for i in $(seq 6); do
    out="$(start_browser "$id" "$n")"
    status=$?
    expect "repeated start $i succeeds" test "$status" = 0
    expect "repeated start $i prints the same ports" test "$out" = "$first"
  done
  mapfile -d '' -t argv < "/proc/$(cat "$work/stubs/Xtigervnc.$port")/cmdline"
  expect "the display runs without the blacklist" \
    grep -qxF -- -UseBlacklist=0 <(printf '%s\n' "${argv[@]}")
  expect "nothing connected to the display's RFB port" test ! -s "$work/stubs/connections.$port"
}

# Listens on 127.0.0.1:<port> and sends the RFB banner to every connection, which it keeps open.
rfb_target='import socket, sys
server = socket.create_server(("127.0.0.1", int(sys.argv[1])))
connections = []
while True:
    connections.append(server.accept()[0])
    connections[-1].sendall(b"RFB 003.008\n")'

# Loads /vnc.html from 127.0.0.1:<port> on 600 connections it keeps open, then opens a WebSocket.
# Prints how many responses said `Connection: close`, how many connections the server closed, and
# the first WebSocket frame.
novnc_client='import socket, sys, time

def request(path, *headers):
    connection = socket.create_connection(("127.0.0.1", int(sys.argv[1])), timeout=5)
    lines = [f"GET {path} HTTP/1.1", "Host: localhost", *headers, "", ""]
    connection.sendall("\r\n".join(lines).encode())
    return connection

def read_until(connection, complete):
    data = b""
    try:
        while not complete(data):
            chunk = connection.recv(4096)
            if not chunk:
                break
            data += chunk
    except OSError:
        pass
    return data

connections, closing = [], 0
for _ in range(600):
    connections.append(request("/vnc.html"))
    response = read_until(connections[-1], lambda data: data.endswith(b"\r\n\r\nnoVNC"))
    closing += response.startswith(b"HTTP/1.1 200 ") and b"\r\nConnection: close\r\n" in response

closed, deadline = 0, time.monotonic() + 3
for connection in connections:
    connection.settimeout(max(0.001, deadline - time.monotonic()))
    try:
        closed += connection.recv(1) == b""
    except OSError:
        pass

viewer = request("/websockify", "Upgrade: websocket", "Connection: Upgrade",
    "Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==", "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Protocol: binary")
# A 12-byte binary frame is its two-byte header and the payload.
head, _, frame = read_until(viewer, lambda data: len(data.partition(b"\r\n\r\n")[2]) >= 14).partition(b"\r\n\r\n")
upgraded = head.startswith(b"HTTP/1.1 101 ") and b"\r\nConnection: close" not in head
print(f"closing={closing}")
print(f"closed={closed}")
print(f"upgraded={upgraded}")
print(f"frame={frame}")'

# t. Six hundred loads of a noVNC file on connections the client never closes: each response says
# `Connection: close` and the server closes the connection, and a viewer then gets the display's
# RFB banner over its WebSocket.
case_novnc_files_close() {
  local port=$((base + 100)) web="$work/novnc" out="$work/novnc.out"
  if ! /usr/bin/python3 -c 'import websockify' 2>/dev/null; then
    case_skipped="no websockify module for /usr/bin/python3"
    return
  fi
  mkdir -p "$web"
  printf noVNC > "$web/vnc.html"
  python3 -c "$rfb_target" $((port + 1)) &
  "${WEBSOCKIFY_UNDER_TEST:-$runtime/guilds-websockify}" --web "$web" "$port" "127.0.0.1:$((port + 1))" >&2 &
  expect "the display answers" wait_for port_answers $((port + 1))
  expect "noVNC answers" wait_for port_answers "$port"
  timeout 60 python3 -c "$novnc_client" "$port" > "$out"
  cat "$out" >&2
  expect "every response says Connection: close" grep -qxF closing=600 "$out"
  expect "the server closes every connection" grep -qxF closed=600 "$out"
  expect "the WebSocket upgrade is accepted" grep -qxF upgraded=True "$out"
  expect "the viewer receives the RFB banner" grep -qxF 'frame=b'\''\x82\x0cRFB 003.008\n'\' "$out"
}

environ_unreadable() {
  ! cat "/proc/$1/environ" >/dev/null 2>&1
}

wait_for() {
  local _
  for _ in $(seq 50); do
    if "$@"; then return 0; fi
    sleep 0.1
  done
  return 1
}

failures=0
for name in stop_overlaps_restart orphan_purge siblings_untouched fail_closed successor_pid_kept \
  dead_display lock_survives_purge unreadable_bystander unreadable_child \
  unrelated_group unreadable_group ambiguous_group earlier_terminal earlier_supervisor \
  arguments_not_logged cleared_environment_member other_agent_joins_group terminal_tokens_masked \
  display_not_probed novnc_files_close; do
  case_failed=0
  case_skipped=""
  started=$SECONDS
  # The scripts' diagnostics and the shell's notices of killed jobs, shown when the case fails.
  { "case_$name"; kill_test_processes; } 2>"$work/case.err"
  if [ -n "$case_skipped" ]; then
    echo "SKIP $name ($case_skipped)"
  elif [ "$case_failed" = 0 ]; then
    echo "PASS $name ($((SECONDS - started))s)"
  else
    echo "FAIL $name ($((SECONDS - started))s)"
    sed 's/^/  │ /' "$work/case.err"
    failures=$((failures + 1))
  fi
done
[ "$failures" = 0 ]
