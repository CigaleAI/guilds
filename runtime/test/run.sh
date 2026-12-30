#!/usr/bin/env bash
# Tests of agent-browser-start, agent-browser-stop, agent-cli-start and guilds-websockify, run as any user without
# Docker, on Linux or macOS: the scripts run from a scratch directory laid out as on the runtime
# image, with /run/guilds and /home moved into it (GUILDS_RUN_ROOT, GUILDS_HOME_ROOT) and the
# display, noVNC, relay, Chrome and ttyd replaced by the programs in stubs/. Prints PASS, FAIL or
# SKIP for each case; exits 1 when any fails.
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
mkdir -p "$bin" "$work/lib/guilds" "$work/run" "$work/home" "$work/x11" "$work/state"
cp "$runtime/agent-browser-start" "$runtime/agent-browser-stop" "$runtime/agent-cli-start" "$bin/"
cp "$runtime/agent-lib.sh" "$work/lib/guilds/"
# Run from the scratch directory, so the command line of every process they start names it.
cp -R "$here/stubs" "$work/stubs"

export GUILDS_RUN_ROOT="$work/run" GUILDS_HOME_ROOT="$work/home" GUILDS_X11_UNIX="$work/x11"
export GUILDS_LOCALE_SCRIPT="$work/stubs/guilds-locale" STUB_STATE="$work/state"
# The Linux tools' stand-ins come last, so they run only where the real ones are missing.
export PATH="$work/stubs:$PATH:$work/stubs/linux"
# Ports of one case: base + 10 * case + 0..3; a random base keeps runs side by side apart
# while staying below Linux's default ephemeral range (32768-60999) so client probes do not collide.
base=$((20000 + RANDOM % 1200 * 10))

# Whether the process exists and is not a zombie.
alive() {
  case "$(ps -o stat= -p "$1")" in
    "" | Z*) return 1 ;;
  esac
}

# Ends every process a case started: this shell's children, and those whose command line names the
# scratch directory.
kill_test_processes() {
  local pids
  pids="$(jobs -p) $(ps -A -ww -o pid= -o command= | awk -v work="$work" 'index($0, work) { print $1 }')"
  # Unquoted: one argument for each pid.
  kill -KILL $pids 2>/dev/null
  wait 2>/dev/null
}

cleanup() {
  kill_test_processes
  rm -rf "$work"
}
trap cleanup EXIT

run_dir_of() { echo "$work/run/$1"; }

# Starts the agent's browser on the ports of case number $2.
start_browser() {
  local port=$((base + 10 * $2))
  timeout 90 "$bin/agent-browser-start" "$1" $((900 + $2)) "$port" $((port + 1)) $((port + 2)) $((port + 3)) en-US
}

# The browser supervisors of the agent: the process group leaders running agent-browser-start.
supervisors() {
  ps -A -ww -o pid= -o pgid= -o command= \
    | awk -v command="$bin/agent-browser-start $1 " '$1 == $2 && index($0, command) { print $1 }'
}

# The pid of the stub that serves the port.
server_of() {
  cat "$work/state/server.$1"
}

port_answers() {
  timeout 1 bash -c 'exec 3<>"/dev/tcp/127.0.0.1/$1"' _ "$1" 2>/dev/null
}

wait_for() {
  local _
  for _ in $(seq 50); do
    if "$@"; then return 0; fi
    sleep 0.1
  done
  return 1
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

# noVNC, DevTools and the relay answer but the display does not: the browser is not ready and a
# start replaces the group.
case_dead_display_not_ready() {
  local id=display n=0 port pid_file fake status
  port=$((base + 10 * n))
  pid_file="$(run_dir_of "$id")/browser.pid"
  mkdir -p "${pid_file%/*}"
  setsid bash -c 'for port in "$2" "$3" "$4"; do python3 "$1/stubs/serve.py" "$port" & done; wait' \
    _ "$work" $((port + 1)) $((port + 2)) $((port + 3)) &
  fake=$!
  echo "$fake" > "$pid_file"
  wait_for port_answers $((port + 1)) && wait_for port_answers $((port + 2)) && wait_for port_answers $((port + 3))
  start_browser "$id" "$n" >&2
  status=$?
  expect "the start succeeds" test "$status" = 0
  expect "the group is gone" eval "! alive $fake"
  expect "the pid file names the new supervisor" test "$(cat "$pid_file")" = "$(supervisors "$id")"
  expect "the display answers" port_answers "$port"
}

# The display, the relay or noVNC dies: the supervisor exits, everything else ends with it, and a
# start brings the browser back.
case_component_exit_ends_browser() {
  local id=component n=1 port offset other supervisor status
  port=$((base + 10 * n))
  start_browser "$id" "$n" >&2
  for offset in 0 2 3; do
    supervisor="$(cat "$(run_dir_of "$id")/browser.pid")"
    expect "the supervisor is alive before port +$offset dies" alive "$supervisor"
    kill -KILL "$(server_of $((port + offset)))"
    expect "the supervisor exits when port +$offset dies" wait_for eval "! alive $supervisor"
    for other in 0 1 2 3; do
      expect "port +$other closes when port +$offset dies" wait_for eval "! port_answers $((port + other))"
    done
    start_browser "$id" "$n" >&2
    status=$?
    expect "a start brings the browser back after port +$offset died" test "$status" = 0
    expect "the display answers again after port +$offset died" port_answers "$port"
  done
}

# Chrome alone exits: the supervisor starts another one and keeps the display.
case_chrome_restarted() {
  local id=chrome n=2 port supervisor display chrome
  port=$((base + 10 * n))
  start_browser "$id" "$n" >&2
  supervisor="$(cat "$(run_dir_of "$id")/browser.pid")"
  display="$(server_of "$port")"
  chrome="$(server_of $((port + 1)))"
  kill -KILL "$chrome"
  expect "Chrome is gone" wait_for eval "! alive $chrome"
  expect "DevTools answers again" wait_for port_answers $((port + 1))
  expect "another Chrome serves it" test "$(server_of $((port + 1)))" != "$chrome"
  expect "the supervisor is the same" alive "$supervisor"
  expect "the display is the same" alive "$display"
}

# The pid file names a group whose leader ends on TERM and whose other member ignores it: a start
# ends both and succeeds.
case_group_ignoring_term_replaced() {
  local id=stubborn n=3 pid_file leader member status
  pid_file="$(run_dir_of "$id")/browser.pid"
  mkdir -p "${pid_file%/*}"
  setsid bash -c '
    bash -c "trap \"\" TERM; echo \$\$ > \"\$1/member.pid\"; while :; do sleep 0.1; done" _ "$1" &
    trap "exit 0" TERM
    while :; do sleep 0.1; done' _ "$work" &
  leader=$!
  echo "$leader" > "$pid_file"
  expect "the member is started" wait_for test -s "$work/member.pid"
  member="$(cat "$work/member.pid")"
  start_browser "$id" "$n" >&2
  status=$?
  expect "the start succeeds" test "$status" = 0
  expect "the leader is gone" eval "! alive $leader"
  expect "the member is gone" eval "! alive $member"
  expect "the pid file names the new supervisor" test "$(cat "$pid_file")" = "$(supervisors "$id")"
}

# The pid file names a group that ended and whose parent never reaps it: a start succeeds.
case_unreaped_group_replaced() {
  local id=unreaped n=4 pid_file ended status
  pid_file="$(run_dir_of "$id")/browser.pid"
  mkdir -p "${pid_file%/*}"
  python3 -c 'import subprocess, sys, time
child = subprocess.Popen(["true"], start_new_session=True)
with open(sys.argv[1], "w") as pid_file:
    pid_file.write(str(child.pid))
time.sleep(300)' "$pid_file" &
  expect "the group is started" wait_for test -s "$pid_file"
  ended="$(cat "$pid_file")"
  expect "the group has ended" wait_for eval "! alive $ended"
  expect "the group is not reaped" test -n "$(ps -o stat= -p "$ended")"
  start_browser "$id" "$n" >&2
  status=$?
  expect "the start succeeds" test "$status" = 0
}

# Two starts at once, five times: both succeed and leave one supervisor, the one the pid file names.
case_concurrent_starts() {
  local id n=5 round first
  for round in 1 2 3 4 5; do
    id="concurrent$round"
    start_browser "$id" "$n" >&2 &
    first=$!
    start_browser "$id" "$n" >&2
    expect "the second start of round $round succeeds" test $? = 0
    wait "$first"
    expect "the first start of round $round succeeds" test $? = 0
    expect "one supervisor is left in round $round, the one the pid file names" \
      test "$(supervisors "$id")" = "$(cat "$(run_dir_of "$id")/browser.pid")"
    kill_test_processes
  done
}

# Repeated starts of a live browser: each prints the same ports, none connects to the display's
# RFB port, and the display runs without TigerVNC's blacklist.
case_display_not_probed() {
  local id=unprobed n=6 port first out status i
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
  expect "the display runs without the blacklist" \
    grep -qF -- " -UseBlacklist=0 " <(ps -ww -o command= -p "$(server_of "$port")")
  expect "nothing connected to the display's RFB port" test ! -s "$work/state/connections.$port"
}

# A stop closes Chrome while its display runs, then ends the rest; another one, with no browser or
# before any start, does nothing. A Chrome that does not close is ended all the same.
case_stop_closes_chrome_first() {
  local id=stopped n=9 port supervisor chrome status
  port=$((base + 10 * n))
  timeout 20 "$bin/agent-browser-stop" "$id" >&2
  expect "a stop before any start succeeds" test $? = 0
  start_browser "$id" "$n" >&2
  supervisor="$(cat "$(run_dir_of "$id")/browser.pid")"
  rm -f "$work"/state/display.*
  echo "$(server_of "$port")" > "$work/state/display.$((900 + n))"
  timeout 20 "$bin/agent-browser-stop" "$id" >&2
  status=$?
  expect "the stop succeeds" test "$status" = 0
  expect "Chrome closed, its display still up" test "$(cat "$work/state/closed.$((port + 1))")" = 1
  expect "the group is gone" eval "! alive $supervisor"
  expect "the display is gone" eval "! port_answers $port"
  expect "the pid file is gone" test ! -e "$(run_dir_of "$id")/browser.pid"
  timeout 20 "$bin/agent-browser-stop" "$id" >&2
  expect "a stop with no browser succeeds" test $? = 0

  start_browser "$id" "$n" >&2
  chrome="$(server_of $((port + 1)))"
  kill -STOP "$chrome"
  timeout 20 "$bin/agent-browser-stop" "$id" >&2
  expect "a stop of a Chrome that hangs succeeds" test $? = 0
  expect "the Chrome that hangs is gone" eval "! alive $chrome"
}

# A terminal that fails to start, with an earlier start's token in its log: the start fails and
# prints the log with every token masked.
case_terminal_tokens_masked() {
  local id=masked port=$((base + 70)) run_dir status err="$work/masked.err"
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

# Six hundred loads of a noVNC file on connections the client never closes: each response says
# `Connection: close` and the server closes the connection, and a viewer then gets the display's
# RFB banner over its WebSocket.
case_novnc_files_close() {
  local port=$((base + 80)) web="$work/novnc" out="$work/novnc.out"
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

failures=0
for name in dead_display_not_ready component_exit_ends_browser chrome_restarted \
  group_ignoring_term_replaced unreaped_group_replaced concurrent_starts display_not_probed stop_closes_chrome_first \
  terminal_tokens_masked novnc_files_close; do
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
