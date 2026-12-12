"""Unit tests of the bridge's run logic against a fake daemon connection.

Run with: python3 -m unittest discover -s tests
"""
import os
import sys
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "bridge"))
import codex_agent as ca  # noqa: E402


class FakeClient:
    """Records requests; the test answers them by id."""

    def __init__(self):
        self.calls = []  # [method, params, callback, deadline]
        self.callbacks = {}

    def call(self, method, params, callback):
        self.calls.append([method, params, callback, time.monotonic() + ca.REQUEST_TIMEOUT])

    def expire(self):
        for entry in self.calls:
            if entry[2] and time.monotonic() >= entry[3]:
                callback, entry[2] = entry[2], None
                callback({"error": {"message": f"{entry[0]}: no answer from the Codex app-server"}})

    def answer(self, method, result=None, error=None):
        for entry in self.calls:
            if entry[0] == method and entry[2]:
                callback, entry[2] = entry[2], None
                return callback({"error": {"message": error}} if error else {"result": result or {}})
        raise AssertionError(f"no pending {method}")


def note(method, **params):
    return {"method": method, "params": {"threadId": "T", **params}}


class RunTest(unittest.TestCase):
    def setUp(self):
        self.events = []
        self._emit = ca.emit
        ca.emit = lambda event, /, **kw: self.events.append({"type": event, **kw})
        self.c = FakeClient()
        self.run = ca.Run(self.c, "T", 600, None)

    def tearDown(self):
        ca.emit = self._emit

    def acks(self):
        return [e for e in self.events if e["type"] == "ack"]

    def test_cli_fast_flags(self):
        for command in ("start", "send", "attach"):
            for fast in (False, True):
                argv = ["bridge", command] + (["--fast"] if fast else [])
                argv += ["hello"] if command == "start" else ["T", "hello"] if command == "send" else ["T"]
                client = FakeClient()
                client.request = lambda *args: {"thread": {"id": "T", "status": {"type": "active"},
                                                           "turns": [{"id": "U", "status": "inProgress"}]}}
                with self.subTest(command=command, fast=fast), patch.object(sys, "argv", argv), \
                     patch.object(ca, "Client", return_value=client), patch.object(ca.Run, "loop"):
                    ca.main()
                if command != "attach":
                    self.assertEqual(client.calls[-1][1].get("serviceTierForTurn"), "priority" if fast else None)
                    self.assertNotIn("serviceTier", client.calls[-1][1])

    def test_tiers_and_recovery(self):
        for fast in (False, True):
            with self.subTest(fast=fast):
                c = FakeClient()
                run = ca.Run(c, "T", 600, None, fast=fast)
                run.begin_turn("go")
                params = c.calls[-1][1]
                self.assertNotIn("serviceTier", params)
                self.assertEqual(params.get("serviceTierForTurn"), "priority" if fast else None)
                run.recover()
                self.assertEqual(c.calls[-1][1], {**params, "input": [{"type": "text", "text": ca.RECOVERY_PROMPT}]})

    def test_fast_turn_failure_is_reported(self):
        run = ca.Run(self.c, "T", 600, None, fast=True)
        run.begin_turn("go")
        self.c.answer("turn/start", error="unsupported service tier")
        self.assertTrue(run.done)
        self.assertIn("unsupported service tier", run.error)

    # 6: only this run's own turn ends it
    def test_old_turn_completing_does_not_end_a_new_turn(self):
        self.run.begin_turn("go")
        self.run.on_event(note("turn/completed", turn={"id": "OLD", "status": "interrupted", "items": []}))
        self.assertFalse(self.run.done)
        self.c.answer("turn/start", {"turn": {"id": "NEW"}})
        self.assertFalse(self.run.done)
        self.assertEqual(self.run.turn_id, "NEW")
        self.run.on_event(note("turn/completed", turn={"id": "NEW", "status": "completed", "items": [
            {"type": "agentMessage", "phase": "final_answer", "text": "OK"}]}))
        self.assertEqual((self.run.done, self.run.status, self.run.final), (True, "completed", "OK"))

    def test_own_turn_completing_before_turn_start_answers_is_kept(self):
        self.run.begin_turn("go")
        self.run.on_event(note("turn/completed", turn={"id": "NEW", "status": "completed", "items": []}))
        self.assertFalse(self.run.done)
        self.c.answer("turn/start", {"turn": {"id": "NEW"}})
        self.assertEqual((self.run.done, self.run.status), (True, "completed"))

    # 7: stop only counts once the interrupt is accepted
    def test_refused_interrupt_leaves_the_run_running(self):
        self.run.set_turn("U1")
        self.run.control({"cmd": "stop", "id": "s1"})
        self.c.answer("turn/interrupt", error="no active turn")
        self.assertEqual(self.acks()[-1]["ok"], False)
        self.assertEqual(self.run.phase, "running")
        self.run.deadline = None
        self.run.tick()
        self.assertFalse(self.run.done)

    def test_accepted_interrupt_ends_the_run_interrupted(self):
        self.run.set_turn("U1")
        self.run.control({"cmd": "stop", "id": "s1"})
        self.assertEqual(self.run.phase, "running")  # not yet accepted
        self.c.answer("turn/interrupt")
        self.assertEqual((self.acks()[-1]["ok"], self.run.phase), (True, "stopping"))
        self.run.on_event(note("turn/completed", turn={"id": "U1", "status": "interrupted", "items": []}))
        self.assertEqual((self.run.status, self.run.error), ("interrupted", "stopped on request"))

    # 8: any tool-like item in flight is work, not a stall
    def test_tool_call_in_flight_is_never_a_stall(self):
        self.run.set_turn("U1")
        self.run.on_event(note("item/started", turnId="U1", item={"id": "i1", "type": "mcpToolCall", "server": "docs", "tool": "search"}))
        self.assertEqual(self.events[-1]["type"], "running")
        self.assertEqual(self.events[-1]["command"], "docs.search")
        self.run.last_event -= 10_000
        self.run.tick()
        self.assertEqual(self.run.stalls, 0)
        self.run.on_event(note("item/completed", turnId="U1", item={"id": "i1", "type": "mcpToolCall", "server": "docs", "tool": "search"}))
        self.assertEqual(self.events[-1]["type"], "idle")
        self.run.last_event -= 10_000
        self.run.tick()
        self.assertEqual(self.run.stalls, 1)
        self.assertEqual(self.run.phase, "recovering")

    def test_reasoning_alone_can_stall(self):
        self.run.set_turn("U1")
        self.run.on_event(note("item/started", turnId="U1", item={"id": "r1", "type": "reasoning"}))
        self.run.last_event -= 10_000
        self.run.tick()
        self.assertEqual(self.run.stalls, 1)

    # 3: a request the daemon never answers fails the run
    def test_unanswered_turn_start_fails_the_run(self):
        self.run.begin_turn("go")
        self.c.calls[-1][3] = time.monotonic() - 1
        self.run.tick()
        self.assertEqual(self.run.status, "failed")
        self.assertIn("no answer", self.run.error)

    # 10: a recovery cut short by a reload is finished on attach
    def test_resume_recovery_of_an_interrupted_turn_starts_the_recovery_turn(self):
        self.run.stalls = 1
        self.run.resume_recovery({"id": "U1", "status": "interrupted", "items": []}, live=False)
        method, params = self.c.calls[-1][:2]
        self.assertEqual(method, "turn/start")
        self.assertIn("stalled", params["input"][0]["text"])
        self.c.answer("turn/start", {"turn": {"id": "U2"}})
        self.run.on_event(note("turn/completed", turn={"id": "U2", "status": "completed", "items": []}))
        self.assertEqual(self.run.status, "completed")


if __name__ == "__main__":
    unittest.main()
