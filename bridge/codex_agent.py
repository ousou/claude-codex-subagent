#!/usr/bin/env python3
"""Drive Codex as a subagent through the local app-server daemon.

Threads created here live in the shared Codex daemon, so you can watch/join them
live from a terminal with:  codex resume <thread-id>

Usage:
  codex_agent.py start [--cwd DIR] [--sandbox MODE] [--model M] [--effort E] PROMPT
  codex_agent.py send THREAD_ID PROMPT        # follow-up turn in an existing thread
  codex_agent.py list [N]                     # recent threads
  codex_agent.py models                       # available models, as JSON
Prompt may be '-' to read from stdin.
Progress goes to stderr; the final agent message goes to stdout.
"""
import argparse, base64, json, os, socket, struct, subprocess, sys, threading, queue, time

SANDBOX = {"read-only": "read-only", "workspace-write": "workspace-write",
           "danger-full-access": "danger-full-access"}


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

    def request(self, method, params, on_event=None):
        rid = self.next_id; self.next_id += 1
        self._send({"id": rid, "method": method, "params": params})
        while True:
            msg = self.q.get()
            if msg is None:
                raise SystemExit("codex app-server connection closed")
            if msg.get("id") == rid and "method" not in msg:
                if "error" in msg:
                    raise SystemExit(f"{method} failed: {msg['error']}")
                return msg.get("result")
            self.handle(msg, on_event)

    def handle(self, msg, on_event):
        if "id" in msg and "method" in msg:  # server -> client request (approval etc.)
            m = msg["method"]
            log(f"[codex asks: {m}] declining (run with a broader --sandbox if needed)")
            result = {"decision": "decline"}
            if "requestUserInput" in m or "elicitation" in m.lower():
                result = {"action": "decline"}
            self._send({"id": msg["id"], "result": result})
        elif on_event:
            on_event(msg)


EVENTS = False  # --events: JSON lines on stderr instead of human text


def log(s):
    if not EVENTS:
        print(s, file=sys.stderr, flush=True)


def emit(kind, **kw):
    if EVENTS:
        print(json.dumps({"type": kind, **kw}), file=sys.stderr, flush=True)


def run_turn(c, thread_id, prompt, effort=None):
    state = {"final": "", "done": False, "status": None}

    def on_event(msg):
        m, p = msg.get("method", ""), msg.get("params", {}) or {}
        if p.get("threadId") not in (None, thread_id):
            return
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
                    state["final"] = text
                    emit("message", text=text[:200])
            elif t == "commandExecution":
                log(f"  $ {it.get('command')}  (exit {it.get('exitCode')})")
                emit("command", command=it.get("command"), exitCode=it.get("exitCode"))
            elif t == "fileChange":
                for ch in it.get("changes", []) or []:
                    log(f"  ~ {ch.get('path')}")
                    emit("file", path=ch.get("path"))
            elif t == "mcpToolCall":
                log(f"  tool {it.get('server')}.{it.get('tool')}")
        elif m == "item/started" and (p.get("item") or {}).get("type") == "commandExecution":
            emit("running", command=p["item"].get("command"))
        elif m == "thread/tokenUsage/updated":
            total = ((p.get("tokenUsage") or {}).get("total") or {}).get("totalTokens")
            if isinstance(total, int):
                emit("tokens", total=total)
        elif m == "turn/completed":
            state["done"] = True
            state["status"] = (p.get("turn") or {}).get("status")
        elif m == "error":
            log(f"  error: {p}")
            emit("error", message=((p.get("error") or {}).get("message") or str(p))[:300])

    params = {"threadId": thread_id, "input": [{"type": "text", "text": prompt}]}
    if effort:
        params["effort"] = effort
    c.request("turn/start", params, on_event)
    while not state["done"]:
        msg = c.q.get()
        if msg is None:
            raise SystemExit("connection closed mid-turn")
        c.handle(msg, on_event)
    emit("done", status=state["status"] or "completed")
    if state["status"] not in (None, "completed"):
        log(f"[turn status: {state['status']}]")
    return state["final"]


def read_prompt(s):
    return sys.stdin.read() if s == "-" else s


def main():
    global EVENTS
    ap = argparse.ArgumentParser()
    ap.add_argument("--events", action="store_true", help="JSON progress events on stderr")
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
    l = sub.add_parser("list")
    l.add_argument("n", nargs="?", type=int, default=10)
    sub.add_parser("models")
    a = ap.parse_args()
    EVENTS = a.events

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
    else:
        tid = a.thread_id
        res = c.request("thread/resume", {"threadId": tid}) or {}

    log(f"[codex thread {tid}]  watch live: codex resume {tid}")
    emit("thread", id=tid, model=res.get("model"),
         effort=a.effort or res.get("reasoningEffort"))
    out = run_turn(c, tid, read_prompt(a.prompt), a.effort)
    print(out)
    print(f"\n[thread_id: {tid}]")


if __name__ == "__main__":
    main()
