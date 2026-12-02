#!/usr/bin/env python3
"""
AC Zero-Dependency PTY Bridge (macOS / Linux).

Spawns an interactive process inside a real POSIX PTY using Python 3 stdlib
(pty, termios, fcntl, os, select, signal) and communicates with the parent
Node.js daemon over newline-delimited JSON (NDJSON) frames on stdin/stdout.

Protocol (Parent -> Bridge on stdin):
  {"t": "i", "d": "<base64-bytes>"}        # Write input bytes to PTY master
  {"t": "r", "cols": 120, "rows": 36}      # Resize PTY via TIOCSWINSZ
  {"t": "s", "sig": "SIGINT"|"SIGTERM"|...}# Send signal to child process group
  {"t": "k"}                               # Terminate child process group

Protocol (Bridge -> Parent on stdout):
  {"t": "ready", "pid": 12345}             # Child spawned successfully
  {"t": "o", "d": "<base64-bytes>"}        # Raw PTY output bytes
  {"t": "x", "code": 0, "signal": null}    # Child exited
  {"t": "err", "message": "..."}           # Fatal bridge error
"""

import base64
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


def emit(obj):
    sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def set_winsize(fd, rows, cols):
    rows = max(5, min(500, int(rows)))
    cols = max(20, min(500, int(cols)))
    winsize = struct.pack("HHHH", rows, cols, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)


def decode_signal(name):
    mapping = {
        "SIGINT": signal.SIGINT,
        "SIGTERM": signal.SIGTERM,
        "SIGKILL": signal.SIGKILL,
        "SIGHUP": signal.SIGHUP,
        "SIGWINCH": signal.SIGWINCH,
    }
    return mapping.get(str(name).upper(), signal.SIGTERM)


def kill_pg(pid, sig):
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        pass
    except PermissionError:
        try:
            os.kill(pid, sig)
        except OSError:
            pass
    except OSError:
        pass


def main():
    if len(sys.argv) < 2:
        emit({"t": "err", "message": "Missing JSON spawn config argument"})
        return 1

    try:
        cfg = json.loads(sys.argv[1])
    except Exception as exc:
        emit({"t": "err", "message": f"Invalid spawn config JSON: {exc}"})
        return 1

    cmd = cfg.get("cmd")
    args = cfg.get("args") or []
    cwd = cfg.get("cwd") or os.getcwd()
    cols = int(cfg.get("cols") or 120)
    rows = int(cfg.get("rows") or 36)
    env_override = cfg.get("env") or {}
    unset_keys = cfg.get("unsetEnv") or []

    if not cmd:
        emit({"t": "err", "message": "Missing cmd in spawn config"})
        return 1

    env = dict(os.environ)
    for key in unset_keys:
        env.pop(key, None)
    for k, v in env_override.items():
        if v is None:
            env.pop(k, None)
        else:
            env[str(k)] = str(v)

    env.setdefault("TERM", "xterm-256color")
    env.setdefault("COLORTERM", "truecolor")
    env.setdefault("LANG", "en_US.UTF-8")

    master_fd, slave_fd = pty.openpty()
    try:
        set_winsize(slave_fd, rows, cols)
    except OSError:
        pass

    pid = os.fork()
    if pid == 0:
        # Child process
        try:
            os.close(master_fd)
            os.setsid()
            try:
                fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            except OSError:
                pass
            os.dup2(slave_fd, 0)
            os.dup2(slave_fd, 1)
            os.dup2(slave_fd, 2)
            if slave_fd > 2:
                os.close(slave_fd)
            os.chdir(cwd)
            os.execvpe(cmd, [cmd] + [str(a) for a in args], env)
        except Exception as exc:
            sys.stderr.write(f"ac pty_bridge exec failed: {exc}\n")
            sys.stderr.flush()
            os._exit(127)

    # Parent bridge process
    os.close(slave_fd)

    # Set master and stdin non-blocking
    for fd in (master_fd, sys.stdin.fileno()):
        flags = fcntl.fcntl(fd, fcntl.F_GETFL)
        fcntl.fcntl(fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)

    shutdown_requested = False

    def on_term(_signum, _frame):
        nonlocal shutdown_requested
        shutdown_requested = True
        kill_pg(pid, signal.SIGTERM)

    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGINT, on_term)
    signal.signal(signal.SIGHUP, on_term)

    emit({"t": "ready", "pid": pid})

    stdin_fd = sys.stdin.fileno()
    stdin_buf = b""
    stdin_closed = False
    child_exited = False
    exit_code = None
    exit_sig = None

    def write_all_pty(data):
        view = memoryview(data)
        total = 0
        deadline = time.monotonic() + 2.0
        while total < len(view):
            try:
                n = os.write(master_fd, view[total:])
                if n <= 0:
                    break
                total += n
            except OSError as exc:
                if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                    if time.monotonic() > deadline:
                        break
                    select.select([], [master_fd], [], 0.02)
                else:
                    break

    def handle_control_line(line):
        nonlocal shutdown_requested
        if not line.strip():
            return
        try:
            msg = json.loads(line)
        except Exception:
            return
        t = msg.get("t")
        if t == "i":
            raw = base64.b64decode(msg.get("d") or "")
            if raw:
                write_all_pty(raw)
        elif t == "r":
            try:
                set_winsize(master_fd, msg.get("rows", 36), msg.get("cols", 120))
                kill_pg(pid, signal.SIGWINCH)
            except OSError:
                pass
        elif t == "s":
            kill_pg(pid, decode_signal(msg.get("sig", "SIGTERM")))
        elif t == "k":
            shutdown_requested = True
            kill_pg(pid, signal.SIGTERM)

    try:
        while not child_exited:
            rlist = [master_fd]
            if not stdin_closed:
                rlist.append(stdin_fd)

            try:
                readable, _, _ = select.select(rlist, [], [], 0.05)
            except InterruptedError:
                readable = []
            except OSError:
                readable = []

            if master_fd in readable:
                while True:
                    try:
                        chunk = os.read(master_fd, 16384)
                        if not chunk:
                            break
                        emit({"t": "o", "d": base64.b64encode(chunk).decode("ascii")})
                    except OSError as exc:
                        if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                            break
                        if exc.errno == errno.EIO:
                            break
                        break

            if not stdin_closed and stdin_fd in readable:
                try:
                    data = os.read(stdin_fd, 65536)
                    if not data:
                        stdin_closed = True
                        shutdown_requested = True
                        kill_pg(pid, signal.SIGTERM)
                    else:
                        stdin_buf += data
                        while b"\n" in stdin_buf:
                            line_bytes, stdin_buf = stdin_buf.split(b"\n", 1)
                            handle_control_line(line_bytes.decode("utf-8", errors="replace"))
                except OSError as exc:
                    if exc.errno not in (errno.EAGAIN, errno.EWOULDBLOCK):
                        stdin_closed = True

            # Check child status
            try:
                waited_pid, status = os.waitpid(pid, os.WNOHANG)
                if waited_pid == pid:
                    child_exited = True
                    if os.WIFEXITED(status):
                        exit_code = os.WEXITSTATUS(status)
                    elif os.WIFSIGNALED(status):
                        exit_sig = os.WTERMSIG(status)
                        exit_code = 128 + exit_sig
            except ChildProcessError:
                child_exited = True
                exit_code = 0

            if shutdown_requested and not child_exited:
                # Give child brief grace then force kill
                time.sleep(0.15)
                try:
                    waited_pid, status = os.waitpid(pid, os.WNOHANG)
                    if waited_pid == pid:
                        child_exited = True
                        exit_code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else 143
                    else:
                        kill_pg(pid, signal.SIGKILL)
                except ChildProcessError:
                    child_exited = True

        # Drain any trailing output in master PTY buffer
        for _ in range(8):
            try:
                chunk = os.read(master_fd, 16384)
                if not chunk:
                    break
                emit({"t": "o", "d": base64.b64encode(chunk).decode("ascii")})
            except OSError:
                break
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass
        if not child_exited:
            kill_pg(pid, signal.SIGKILL)
            try:
                os.waitpid(pid, 0)
            except OSError:
                pass

    emit({"t": "x", "code": exit_code if exit_code is not None else 0, "signal": exit_sig})
    return 0


if __name__ == "__main__":
    sys.exit(main())
