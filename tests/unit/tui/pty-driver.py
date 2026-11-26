"""Drive a command in a pseudo-terminal for tests/unit/tui/pty.test.ts.

Usage: python3 -I pty-driver.py <plan.json>

The plan: {"cmd": [...], "cwd": "...", "env": {...}, "cols": 100, "rows": 30,
"steps": [{"wait": "text", "timeout": 10} | {"send": "q"} | {"sleep": 0.2} | {"exec": [...]}]}.
An exec step runs a command to its end (in the plan's cwd and env, outside the pty)
while the output keeps being read, e.g. to change the state database under the TUI.
A wait looks for the text, escape sequences aside, in what was written after
the text the previous wait found. Prints one JSON object: the exit code ("hung" when it
didn't exit), the output (UTF-8), whether the terminal modes (termios) were
restored, and the first wait that timed out. Prints {"skip": why} when this
machine has no pseudo-terminals. Standard library only.
"""
import json
import os
import re
import select
import subprocess
import sys
import time

try:
    import fcntl
    import struct
    import termios
except ImportError as error:  # Windows
    print(json.dumps({'skip': f'no termios: {error}'}))
    sys.exit(0)

ESCAPES = re.compile(rb'\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[@-Z\\-_]')
# Answer the queries a terminal answers, so nothing waits on a reply (primary device attributes, cursor position).
REPLIES = [(re.compile(rb'\x1b\[0?c'), b'\x1b[?62;22c'), (re.compile(rb'\x1b\[6n'), b'\x1b[1;1R')]


def find(raw, wanted):
    """Where `wanted` ends in `raw`, ignoring escape sequences; None when it isn't there."""
    text, at = bytearray(), []
    pos = 0
    for match in ESCAPES.finditer(raw):
        text.extend(raw[pos:match.start()])
        at.extend(range(pos, match.start()))
        pos = match.end()
    text.extend(raw[pos:])
    at.extend(range(pos, len(raw)))
    i = bytes(text).find(wanted)
    return None if i < 0 else at[i + len(wanted) - 1] + 1


def main():
    plan = json.load(open(sys.argv[1]))
    try:
        master, slave = os.openpty()
    except OSError as error:
        print(json.dumps({'skip': f'no pseudo-terminal: {error}'}))
        return
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', plan['rows'], plan['cols'], 0, 0))
    before = termios.tcgetattr(slave)

    def child_setup():
        os.setsid()
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)

    proc = subprocess.Popen(plan['cmd'], cwd=plan['cwd'], env=plan['env'], stdin=slave, stdout=slave, stderr=slave,
                            preexec_fn=child_setup, close_fds=True)
    out = bytearray()
    mark = 0

    def pump(seconds):
        deadline = time.monotonic() + seconds
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                return
            ready, _, _ = select.select([master], [], [], min(left, 0.02))
            if not ready:
                if proc.poll() is not None:
                    return
                continue
            try:
                data = os.read(master, 65536)
            except OSError:
                return
            if not data:
                return
            out.extend(data)
            for pattern, reply in REPLIES:
                if pattern.search(data):
                    os.write(master, reply)

    timed_out = None
    exec_failures = []
    for step in plan['steps']:
        if 'wait' in step:
            wanted = step['wait'].encode()
            deadline = time.monotonic() + step.get('timeout', 15)
            while (end := find(bytes(out[mark:]), wanted)) is None:
                if time.monotonic() > deadline or proc.poll() is not None:
                    timed_out = step['wait']
                    break
                pump(0.05)
            if timed_out:
                break
            mark += end
        elif 'send' in step:
            os.write(master, step['send'].encode())
        elif 'sleep' in step:
            pump(step['sleep'])
        elif 'exec' in step:
            job = subprocess.Popen(step['exec'], cwd=plan['cwd'], env=plan['env'], stdin=subprocess.DEVNULL,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            while job.poll() is None:
                pump(0.02)
            if job.returncode != 0:
                exec_failures.append({'cmd': step['exec'], 'code': job.returncode, 'output': job.stdout.read().decode('utf-8', 'replace')})
            job.stdout.close()
    deadline = time.monotonic() + 10
    while proc.poll() is None and time.monotonic() < deadline:
        pump(0.05)
    code = proc.poll()
    if code is None:
        proc.kill()
        proc.wait()
        code = 'hung'
    pump(0.1)
    after = termios.tcgetattr(slave)
    os.close(master)
    os.close(slave)
    print(json.dumps({'exit': code, 'output': out.decode('utf-8', 'replace'), 'termiosRestored': after == before, 'timedOut': timed_out, 'execFailures': exec_failures}))


main()
