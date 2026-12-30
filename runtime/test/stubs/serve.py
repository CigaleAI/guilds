"""Stands in for a browser component: answers every connection to 127.0.0.1:<port> with an empty
JSON object over HTTP, which is all agent-browser-start asks of noVNC, the relay and Chrome.
Usage: serve.py <port> [the component's own arguments, kept for its command line].
It writes its pid to $STUB_STATE/server.<port> once it listens.
With STUB_TERM_SECONDS set, it takes that long to exit on TERM or INT, as Chrome does. On INT, which
closes Chrome with its profile written, it then writes to $STUB_STATE/closed.<port> how many of the
stub displays still run.
With STUB_CONNECTIONS_FILE set, it appends one line to that file per accepted connection."""

import glob
import os
import signal
import socket
import sys
import threading
import time

def running_displays():
    running = []
    for path in glob.glob(f"{os.environ['STUB_STATE']}/display.*"):
        with open(path) as pid_file:
            pid = int(pid_file.read())
        try:
            os.kill(pid, 0)
            running.append(pid)
        except OSError:
            pass
    return running


if os.environ.get("STUB_TERM_SECONDS"):
    def exit_slowly(_signal, _frame):
        time.sleep(float(os.environ["STUB_TERM_SECONDS"]))
        sys.exit(0)

    def close(_signal, _frame):
        time.sleep(float(os.environ["STUB_TERM_SECONDS"]))
        with open(f"{os.environ['STUB_STATE']}/closed.{sys.argv[1]}", "w") as closed:
            closed.write(str(len(running_displays())))
        sys.exit(0)

    signal.signal(signal.SIGTERM, exit_slowly)
    signal.signal(signal.SIGINT, close)


def answer(connection):
    try:
        connection.settimeout(2)
        connection.recv(4096)
        connection.sendall(b"HTTP/1.0 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}")
    except OSError:
        pass
    finally:
        connection.close()


server = socket.socket()
server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
server.bind(("127.0.0.1", int(sys.argv[1])))
server.listen(64)
with open(f"{os.environ['STUB_STATE']}/server.{sys.argv[1]}", "w") as pid_file:
    pid_file.write(str(os.getpid()))
while True:
    connection, _ = server.accept()
    if os.environ.get("STUB_CONNECTIONS_FILE"):
        with open(os.environ["STUB_CONNECTIONS_FILE"], "a") as connections:
            connections.write("connection\n")
    threading.Thread(target=answer, args=(connection,), daemon=True).start()
