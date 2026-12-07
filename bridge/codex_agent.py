#!/usr/bin/env python3
"""Drive Codex as a subagent through the local app-server daemon.

Threads created here live in the shared Codex daemon, so you can watch/join them
live from a terminal with:  codex resume <thread-id>

Usage:
  codex_agent.py start [--cwd DIR] [--sandbox MODE] [--model M] [--effort E] PROMPT
  codex_agent.py send THREAD_ID PROMPT        # follow-up turn in an existing thread
  codex_agent.py attach THREAD_ID             # rejoin a thread's running turn and wait for it
  codex_agent.py result THREAD_ID             # the last turn's status and final answer, as JSON
  codex_agent.py list [N]                     # recent threads
  codex_agent.py models                       # available models, as JSON
  codex_agent.py datadir                      # a per-user folder for saved state
Prompt may be '-' to read from stdin.
Progress goes to stderr; the final agent message goes to stdout.

Options for start/send/attach:
  --events          JSON lines on stderr instead of human text
  --control         stdin carries JSON lines: {"cmd": "steer", "text": ..., "id": ...},
                    {"cmd": "stop", "id": ...}; with prompt '-', the first line is
                    {"cmd": "prompt", "text": ...}. Each command is answered with an
                    "ack" event.
  --stall-after S   seconds of silence from Codex, with no command running, that count
                    as a stall (default 600; 0 turns stall detection off). The first
                    stall interrupts the turn and continues the thread once; the second
                    ends the run as "stalled".

Test only: CODEX_AGENT_TEST_WITHHOLD_EVENTS_AFTER=N drops every event of a turn after
its first N (turn/started and turn/completed still pass), so a stall can be provoked.
With CODEX_AGENT_TEST_WITHHOLD_TURNS=K, only the run's first K turns are affected.
"""
import argparse, base64, json, os, socket, struct, subprocess, sys, threading, queue, time

SANDBOX = {"read-only": "read-only", "workspace-write": "workspace-write",
           "danger-full-access": "danger-full-access"}
RECOVERY_PROMPT = ("You appeared stalled (no output for a long time), so your last turn was "
                   "interrupted. Continue the task from where you were.")
GRACE = 30   # seconds an interrupted turn gets to end
POLL = 60    # seconds of quiet before the thread's stored state is checked


class WS:
    """Minimal WebSocket client over a Unix socket (stdlib only)."""
    def __init__(self, path, timeout):
        self.s = socket.socket(socket.AF_UNIX)
        try:
            self.s.settimeout(timeout)
            self.s.connect(path)
            key = base64.b64encode(os.urandom(16)).decode()
            self.s.sendall(("GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\n"
                            "Connection: Upgrade\r\nSec-WebSocket-Key: %s\r\n"
                            "Sec-WebSocket-Version: 13\r\n\r\n" % key).encode())
            buf = b""
            while b"\r\n\r\n" not in buf:
                chunk = self.s.recv(4096)
                if not chunk:
                    raise ConnectionError("daemon closed during websocket handshake")
                buf += chunk
            head, self.buf = buf.split(b"\r\n\r\n", 1)
            if b" 101 " not in head.split(b"\r\n")[0]:
                raise ConnectionError("websocket handshake failed")
            self.s.settimeout(None)
        except OSError:
            self.s.close()
            raise
        self.lock = threading.Lock()

    def _read(self, n):
        while len(self.buf) < n:
            chunk = self.s.recv(65536)
            if not chunk:
                raise OSError("closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def _frame(self, op, payload):
        hdr = bytes([0x80 | op])
        n = len(payload)
        if n < 126: hdr += bytes([0x80 | n])
        elif n < 65536: hdr += bytes([0x80 | 126]) + struct.pack(">H", n)
        else: hdr += bytes([0x80 | 127]) + struct.pack(">Q", n)
        mask = os.urandom(4)
        body = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        with self.lock:
            self.s.sendall(hdr + mask + body)

    def send(self, text):
        self._frame(0x1, text.encode())

    def recv(self):
        parts = []
        while True:
            b1, b2 = self._read(2)
            op, n = b1 & 0x0F, b2 & 0x7F
            if n == 126: n = struct.unpack(">H", self._read(2))[0]
            elif n == 127: n = struct.unpack(">Q", self._read(8))[0]
            mask = self._read(4) if b2 & 0x80 else None
            data = self._read(n)
            if mask:
                data = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
            if op == 0x8:
                return None
            if op == 0x9:
                self._frame(0xA, data); continue
            if op == 0xA:
                continue
            parts.append(data)
            if b1 & 0x80:
                return b"".join(parts).decode()


class Client:
    def __init__(self):
        try:
            subprocess.run(["codex", "app-server", "daemon", "start"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                           timeout=30, check=True)
        except FileNotFoundError:
            raise SystemExit("codex CLI not found on PATH; install Codex and run `codex login`") from None
        except (subprocess.TimeoutExpired, subprocess.CalledProcessError) as e:
            reason = (f"timed out after {e.timeout}s" if isinstance(e, subprocess.TimeoutExpired)
                      else f"exited with status {e.returncode}")
            stderr = (e.stderr or b"").decode(errors="replace").strip()
            raise SystemExit(f"codex app-server daemon start {reason}" + (f": {stderr}" if stderr else "")) from None
        except OSError as e:
            raise SystemExit(f"could not run codex app-server daemon start: {e.strerror}") from None
        sock_path = os.path.expanduser("~/.codex/app-server-control/app-server-control.sock")
        deadline = time.monotonic() + 5
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise SystemExit("could not connect to the Codex app-server control socket; "
                                 "run `codex app-server daemon restart`")
            try:
                self.ws = WS(sock_path, remaining)
                break
            except OSError:
                time.sleep(0.1)
        self.next_id = 1
        self.q = queue.Queue()
        self.callbacks = {}  # request id -> function(response), for calls made mid-turn
        threading.Thread(target=self._reader, daemon=True).start()
        self.request("initialize", {"clientInfo": {"name": "claude-code-bridge",
                                                    "title": "Claude Code", "version": "1.0"}})
        self.notify("initialized")

    def _reader(self):
        try:
            while True:
                txt = self.ws.recv()
                if txt is None:
                    break
                try:
                    self.q.put(json.loads(txt))
                except json.JSONDecodeError:
                    pass
        except OSError:
            pass
        self.q.put(None)

    def _send(self, msg):
        self.ws.send(json.dumps(msg))

    def notify(self, method, params=None):
        self._send({"method": method, **({"params": params} if params is not None else {})})

    def call(self, method, params, callback):
        """Send a request without waiting; `callback(response)` runs from handle()."""
        rid = self.next_id; self.next_id += 1
        self.callbacks[rid] = callback
        self._send({"id": rid, "method": method, "params": params})

    def request(self, method, params, on_event=None):
        rid = self.next_id; self.next_id += 1
        self._send({"id": rid, "method": method, "params": params})
        held = []  # stdin commands that arrive meanwhile: handed back afterwards
        try:
            while True:
                msg = self.q.get()
                if msg is None:
                    raise SystemExit("codex app-server connection closed")
                if "_control" in msg:
                    held.append(msg)
                elif msg.get("id") == rid and "method" not in msg:
                    if "error" in msg:
                        raise SystemExit(f"{method} failed: {error_text(msg)}")
                    return msg.get("result")
                else:
                    self.handle(msg, on_event)
        finally:
            for msg in held:
                self.q.put(msg)

    def handle(self, msg, on_event):
        if "id" in msg and "method" in msg:  # server -> client request (approval etc.)
            m = msg["method"]
            log(f"[codex asks: {m}] declining (run with a broader --sandbox if needed)")
            result = {"decision": "decline"}
            if "requestUserInput" in m or "elicitation" in m.lower():
                result = {"action": "decline"}
            self._send({"id": msg["id"], "result": result})
        elif "id" in msg:
            callback = self.callbacks.pop(msg["id"], None)
            if callback:
                callback(msg)
        elif on_event:
            on_event(msg)


def error_text(msg):
    err = msg.get("error")
    if isinstance(err, dict):
        return str(err.get("message") or err)
    return str(err)


EVENTS = False  # --events: JSON lines on stderr instead of human text


def log(s):
    if not EVENTS:
        print(s, file=sys.stderr, flush=True)


def emit(kind, **kw):
    if EVENTS:
        print(json.dumps({"type": kind, **kw}), file=sys.stderr, flush=True)


def final_answer(turn):
    """A turn's final answer: its last final_answer message, else its last non-commentary one."""
    msgs = [i for i in (turn or {}).get("items") or [] if i.get("type") == "agentMessage"]
    for want in (lambda i: i.get("phase") == "final_answer",
                 lambda i: i.get("phase") != "commentary"):
        found = [i for i in msgs if want(i)]
        if found:
            return found[-1].get("text") or ""
    return ""


def last_turn(c, tid):
    res = c.request("thread/turns/list", {"threadId": tid, "limit": 1, "itemsView": "full"})
    data = (res or {}).get("data") or []
    return data[0] if data else None


def turn_error(turn):
    err = (turn or {}).get("error")
    return str(err.get("message") or "") if isinstance(err, dict) else ""


class Run:
    """One run on a thread: a turn, at most one stall recovery turn, steer and stop."""

    def __init__(self, c, tid, stall_after, effort, stalls=0):
        self.c, self.tid, self.stall_after, self.effort = c, tid, stall_after, effort
        self.turn_id = None
        self.old_turns = set()   # turns given up on in a stall recovery
        self.commands = {}       # commandExecution item id -> (command, started epoch ms)
        self.phase = "running"   # running | recovering | stalling | stopping
        self.stalls = stalls
        self.final = ""
        self.failure = ""
        self.status = None
        self.error = ""
        self.done = False
        self.starting = False
        self.deadline = None
        self.last_event = self.last_poll = time.monotonic()
        self.polling = False
        withhold = os.environ.get("CODEX_AGENT_TEST_WITHHOLD_EVENTS_AFTER", "")
        self.withhold = int(withhold) if withhold.isdigit() and int(withhold) > 0 else None
        turns = os.environ.get("CODEX_AGENT_TEST_WITHHOLD_TURNS", "")
        self.withhold_turns = int(turns) if turns.isdigit() else None
        self.seen = {}

    # --- lifecycle -------------------------------------------------------
    def finish(self, status, error=""):
        if not self.done:
            self.done, self.status, self.error = True, status, error

    def set_turn(self, turn_id):
        self.turn_id = turn_id
        self.last_event = time.monotonic()
        emit("turn", id=turn_id, stalls=self.stalls)

    def begin_turn(self, text):
        self.turn_id = None
        self.commands.clear()
        self.starting = True
        self.last_event = time.monotonic()
        params = {"threadId": self.tid, "input": [{"type": "text", "text": text}]}
        if self.effort:
            params["effort"] = self.effort

        def started(msg):
            self.starting = False
            if "error" in msg:
                self.finish("stalled" if self.stalls else "failed", f"turn/start failed: {error_text(msg)}")
                return
            turn = (msg.get("result") or {}).get("turn") or {}
            if turn.get("id") and self.turn_id is None:
                self.set_turn(turn["id"])
            if self.phase == "stopping":
                self.interrupt()
        self.c.call("turn/start", params, started)

    def adopt(self, turn):
        """Take over a turn already running (attach)."""
        self.set_turn(turn["id"])
        for it in turn.get("items") or []:
            if it.get("type") == "commandExecution" and it.get("status") == "inProgress":
                self.commands[it.get("id")] = (it.get("command"), int(time.time() * 1000))
        self.final = final_answer(turn) if any(
            i.get("type") == "agentMessage" and i.get("phase") != "commentary"
            for i in turn.get("items") or []) else ""
        self.show_command()

    def interrupt(self, callback=None):
        if not self.turn_id:
            if callback:
                callback({"result": {}})
            return
        self.c.call("turn/interrupt", {"threadId": self.tid, "turnId": self.turn_id},
                    callback or (lambda msg: None))

    def recover(self):
        """After the first stall: give up the stalled turn and continue the thread once."""
        if self.turn_id:
            self.old_turns.add(self.turn_id)
        self.phase, self.deadline = "running", None
        log("[stalled: continuing the thread]")
        self.begin_turn(RECOVERY_PROMPT)

    def stall(self, quiet):
        self.stalls += 1
        action = "recover" if self.stalls == 1 else "stop"
        log(f"[no event from Codex for {int(quiet)}s: stall {self.stalls}, {action}]")
        emit("stall", count=self.stalls, quietSeconds=int(quiet), action=action)
        self.phase = "recovering" if action == "recover" else "stalling"
        self.deadline = time.monotonic() + GRACE
        self.interrupt()

    def turn_ended(self, turn):
        status = (turn or {}).get("status") or "completed"
        self.commands.clear()
        if not self.final:
            self.final = final_answer(turn)
        ok = status == "completed"
        if self.phase == "recovering":
            if ok:
                self.finish("completed")
            else:
                self.recover()
        elif self.phase == "stalling":
            self.finish("completed" if ok else "stalled",
                        "" if ok else f"stalled twice: no event from Codex for {int(self.stall_after)}s")
        elif self.phase == "stopping":
            self.finish("completed" if ok else "interrupted", "" if ok else "stopped on request")
        else:
            status = status if status in ("completed", "interrupted", "failed") else "failed"
            self.finish(status, turn_error(turn) or self.failure if status == "failed" else "")

    # --- control commands from stdin ---------------------------------------
    def ack(self, cmd, ident, error=None):
        emit("ack", cmd=cmd, id=ident, ok=error is None, **({"error": error} if error else {}))

    def control(self, obj):
        cmd, ident = obj.get("cmd"), obj.get("id")
        if self.done:
            return self.ack(cmd, ident, "the run has already ended")
        if cmd == "steer":
            text = obj.get("text")
            if not isinstance(text, str) or not text.strip():
                return self.ack(cmd, ident, "steer needs a non-empty text")
            if self.phase != "running" or not self.turn_id:
                return self.ack(cmd, ident, f"no turn to steer right now ({self.phase})")

            def steered(msg):
                if "error" in msg:
                    self.ack(cmd, ident, error_text(msg))
                else:
                    self.last_event = time.monotonic()
                    self.ack(cmd, ident)
            self.c.call("turn/steer", {"threadId": self.tid, "expectedTurnId": self.turn_id,
                                       "input": [{"type": "text", "text": text}]}, steered)
        elif cmd == "stop":
            if self.phase == "stopping":
                return self.ack(cmd, ident)
            self.phase, self.deadline = "stopping", time.monotonic() + GRACE
            if self.turn_id:
                self.interrupt(lambda msg: self.ack(cmd, ident, error_text(msg) if "error" in msg else None))
            else:
                if not self.starting:
                    self.finish("interrupted", "stopped on request")
                self.ack(cmd, ident)
        else:
            self.ack(cmd, ident, f"unknown command {cmd!r}")

    # --- events from Codex -------------------------------------------------
    def show_command(self):
        if self.commands:
            command, since = list(self.commands.values())[-1]
            emit("running", command=command, since=since)

    def on_event(self, msg):
        m, p = msg.get("method", ""), msg.get("params") or {}
        if p.get("threadId") != self.tid:
            return
        turn = (p.get("turn") or {}).get("id") if m.startswith("turn/") else p.get("turnId")
        if (self.withhold and turn and m not in ("turn/started", "turn/completed")
                and (self.withhold_turns is None or len(self.seen) < self.withhold_turns or turn in self.seen)):
            n = self.seen[turn] = self.seen.get(turn, 0) + 1
            if n > self.withhold:
                return  # test switch: pretend Codex went silent
        if m == "turn/completed":
            if turn in self.old_turns:
                return
            if self.turn_id is None or turn == self.turn_id:
                self.last_event = time.monotonic()
                self.turn_ended(p.get("turn"))
            return
        if turn in self.old_turns:
            return
        if m == "turn/started":
            if self.turn_id is None and turn:
                self.set_turn(turn)
            return
        if self.turn_id and turn and turn != self.turn_id:
            return
        self.last_event = time.monotonic()
        if m == "item/completed":
            it = p.get("item", {})
            t = it.get("type")
            if t == "agentMessage":
                text = it.get("text", "")
                if it.get("phase") == "commentary":
                    # A progress note ("I'll read the config first."), not the answer.
                    log(f"  > {text}")
                    emit("commentary", text=text[:300])
                else:
                    self.final = text
                    emit("message", text=text[:200])
            elif t == "commandExecution":
                self.commands.pop(it.get("id"), None)
                log(f"  $ {it.get('command')}  (exit {it.get('exitCode')})")
                emit("command", command=it.get("command"), exitCode=it.get("exitCode"))
                self.show_command()
            elif t == "fileChange":
                for ch in it.get("changes", []) or []:
                    log(f"  ~ {ch.get('path')}")
                    emit("file", path=ch.get("path"))
            elif t == "mcpToolCall":
                log(f"  tool {it.get('server')}.{it.get('tool')}")
        elif m == "item/started" and (p.get("item") or {}).get("type") == "commandExecution":
            it = p["item"]
            self.commands[it.get("id")] = (it.get("command"), int(time.time() * 1000))
            self.show_command()
        elif m == "thread/tokenUsage/updated":
            total = ((p.get("tokenUsage") or {}).get("total") or {}).get("totalTokens")
            if isinstance(total, int):
                emit("tokens", total=total)
        elif m == "error":
            log(f"  error: {p}")
            self.failure = ((p.get("error") or {}).get("message") or str(p))[:300]
            emit("error", message=self.failure)

    # --- the loop ------------------------------------------------------------
    def poll(self):
        """Read the turn's stored state, in case its completion never reached us."""
        self.polling, self.last_poll = True, time.monotonic()

        def got(msg):
            self.polling = False
            turns = ((msg.get("result") or {}).get("data") or []) if "error" not in msg else []
            if turns and turns[0].get("id") == self.turn_id and turns[0].get("status") != "inProgress":
                self.turn_ended(turns[0])
        self.c.call("thread/turns/list", {"threadId": self.tid, "limit": 1, "itemsView": "full"}, got)

    def tick(self):
        now = time.monotonic()
        if self.deadline and now >= self.deadline:
            self.deadline = None
            if self.phase == "recovering":
                self.recover()  # the stalled turn did not end in time; try to continue anyway
            elif self.phase == "stalling":
                self.finish("stalled", "stalled twice, and the turn did not end after an interrupt")
            elif self.phase == "stopping":
                self.finish("interrupted", "stopped on request")
            return
        quiet = now - self.last_event
        if (self.phase == "running" and self.turn_id and not self.commands
                and self.stall_after and quiet >= self.stall_after):
            self.stall(quiet)
        elif self.turn_id and not self.polling and min(quiet, now - self.last_poll) >= POLL:
            self.poll()

    def loop(self):
        while not self.done:
            try:
                msg = self.c.q.get(timeout=1)
            except queue.Empty:
                msg = {}
            if msg is None:
                raise SystemExit("connection to the Codex app-server closed mid-turn")
            if "_control" in msg:
                self.control(msg["_control"])
            elif msg:
                self.c.handle(msg, self.on_event)
            if not self.done:
                self.tick()


def read_control(q):
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if not isinstance(obj, dict):
                raise ValueError
        except ValueError:
            obj = {"cmd": "invalid"}
        q.put({"_control": obj})


def read_prompt(s, control):
    if s != "-":
        return s
    if not control:
        return sys.stdin.read()
    first = json.loads(sys.stdin.readline() or "{}")
    if first.get("cmd") != "prompt" or not isinstance(first.get("text"), str):
        raise SystemExit('with --control and prompt "-", the first stdin line must be {"cmd": "prompt", "text": ...}')
    return first["text"]


def duration(value):
    v = value.strip().lower()
    scale = {"s": 1, "m": 60, "h": 3600}.get(v[-1:], None)
    try:
        return float(v[:-1]) * scale if scale else float(v)
    except ValueError:
        raise argparse.ArgumentTypeError("use seconds or a duration like 90s, 10m, 1h") from None


def data_dir():
    base = os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state")
    return os.path.join(base, "codex-agents")


def thread_result(c, tid):
    """The thread's last turn as JSON: status, final answer, and what the thread is doing."""
    thread = (c.request("thread/read", {"threadId": tid}) or {}).get("thread") or {}
    turn = last_turn(c, tid)
    return {"threadId": tid, "name": thread.get("name"), "model": thread.get("model"),
            "threadStatus": (thread.get("status") or {}).get("type"),
            "turnId": (turn or {}).get("id"), "status": (turn or {}).get("status"),
            "error": turn_error(turn), "answer": final_answer(turn)}


def main():
    global EVENTS
    ap = argparse.ArgumentParser()
    ap.add_argument("--events", action="store_true", help="JSON progress events on stderr")
    ap.add_argument("--control", action="store_true", help="JSON-line commands on stdin")
    ap.add_argument("--stall-after", type=duration, default=600.0)
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("start")
    s.add_argument("--cwd", default=os.getcwd())
    s.add_argument("--sandbox", default="workspace-write", choices=list(SANDBOX))
    s.add_argument("--model")
    # Effort levels differ per model and Codex version: Codex validates them.
    s.add_argument("--effort")
    s.add_argument("--name")
    s.add_argument("prompt")
    f = sub.add_parser("send")
    f.add_argument("thread_id")
    f.add_argument("--effort")
    f.add_argument("prompt")
    t = sub.add_parser("attach")
    t.add_argument("thread_id")
    t.add_argument("--stalls", type=int, default=0, help="stalls this run already had")
    r = sub.add_parser("result")
    r.add_argument("thread_id")
    l = sub.add_parser("list")
    l.add_argument("n", nargs="?", type=int, default=10)
    sub.add_parser("models")
    sub.add_parser("datadir")
    a = ap.parse_args()
    EVENTS = a.events

    if a.cmd == "datadir":
        print(data_dir())
        return
    prompt = read_prompt(a.prompt, a.control) if a.cmd in ("start", "send") else None
    try:
        c = Client()
    except SystemExit as e:
        if EVENTS:
            emit("error", message=str(e))
            raise SystemExit(1) from None
        raise
    if a.cmd == "models":
        models, cursor = [], None
        while True:
            res = c.request("model/list", {"cursor": cursor} if cursor else {})
            for m in res.get("data", []):
                efforts = [e.get("reasoningEffort") if isinstance(e, dict) else e
                           for e in m.get("supportedReasoningEfforts", [])]
                models.append({"id": m.get("id"), "name": m.get("displayName") or m.get("id"),
                               "isDefault": bool(m.get("isDefault")),
                               "efforts": [e for e in efforts if e],
                               "defaultEffort": m.get("defaultReasoningEffort")})
            cursor = res.get("nextCursor")
            if not cursor:
                break
        print(json.dumps(models))
        return

    if a.cmd == "list":
        res = c.request("thread/list", {"limit": a.n})
        for t in res.get("data", []):
            print(t.get("id"), "|", (t.get("name") or t.get("preview") or "")[:80].replace("\n", " "))
        return

    if a.cmd == "result":
        try:
            print(json.dumps(thread_result(c, a.thread_id)))
        except SystemExit as e:
            print(json.dumps({"threadId": a.thread_id, "failure": str(e)}))
            raise SystemExit(1) from None
        return

    effort = getattr(a, "effort", None)
    adopt = None
    if a.cmd == "start":
        params = {"cwd": os.path.abspath(a.cwd), "sandbox": SANDBOX[a.sandbox],
                  "approvalPolicy": "never",
                  # No nesting. Codex 0.174 has no working switch for its spawn_agent
                  # tools (multi_agent / agents.max_depth didn't remove or block them),
                  # so this is an instruction, not enforcement.
                  "developerInstructions": (
                      "You are running as a subagent of another agent. Do not spawn, fork or "
                      "delegate to sub-agents (spawn_agent, followup_task or similar): do all "
                      "work yourself in this thread.")}
        if a.model:
            params["model"] = a.model
        res = c.request("thread/start", params)
        tid = res["thread"]["id"]
        if a.name:
            c.request("thread/name/set", {"threadId": tid, "name": a.name})
    elif a.cmd == "send":
        tid = a.thread_id
        res = c.request("thread/resume", {"threadId": tid, "excludeTurns": True}) or {}
    else:  # attach
        tid = a.thread_id
        res = c.request("thread/read", {"threadId": tid}) or {}
        active = ((res.get("thread") or {}).get("status") or {}).get("type") == "active"
        adopt = None
        if active:
            # Rejoining a running thread subscribes this connection to its live events.
            # Its turns, unlike thread/turns/list's, include the items still in progress,
            # such as a command that is running now.
            res = c.request("thread/resume", {"threadId": tid}) or res
            adopt = ((res.get("thread") or {}).get("turns") or [None])[-1]
        if not adopt or adopt.get("status") != "inProgress":
            adopt = last_turn(c, tid)
        if not (active and adopt and adopt.get("status") == "inProgress"):
            # Nothing running: report how the last turn ended.
            status = (adopt or {}).get("status")
            error = turn_error(adopt)
            if status == "inProgress":
                status, error = "failed", "the turn never finished (the Codex daemon may have restarted)"
            elif status not in ("completed", "interrupted", "failed"):
                status, error = "failed", "the thread has no turns"
            emit("thread", id=tid, model=(res.get("thread") or {}).get("model"))
            emit("done", status=status, **({"error": error} if error else {}))
            print(final_answer(adopt))
            print(f"\n[thread_id: {tid}]")
            return

    model = res.get("model") or (res.get("thread") or {}).get("model")
    log(f"[codex thread {tid}]  watch live: codex resume {tid}")
    emit("thread", id=tid, model=model, effort=effort or res.get("reasoningEffort"))
    run = Run(c, tid, a.stall_after, effort, getattr(a, "stalls", 0))
    if adopt:
        run.adopt(adopt)
    else:
        run.begin_turn(prompt)
    if a.control:
        threading.Thread(target=read_control, args=(c.q,), daemon=True).start()
    run.loop()
    if not run.final:
        try:
            run.final = final_answer(last_turn(c, tid))
        except SystemExit:
            pass
    emit("done", status=run.status, **({"error": run.error} if run.error else {}))
    if run.status != "completed":
        log(f"[turn status: {run.status}{': ' + run.error if run.error else ''}]")
    print(run.final)
    print(f"\n[thread_id: {tid}]")


if __name__ == "__main__":
    main()
