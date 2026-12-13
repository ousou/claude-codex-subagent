"""Unit tests of the bridge's run logic against a fake daemon connection.

Run with: python3 -m unittest discover -s tests
"""
import os
import sys
import time
import unittest
from unittest.mock import Mock, patch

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
                client.request = lambda *args: {"approvalsReviewer": "auto_review",
                                                "thread": {"id": "T", "status": {"type": "active"},
                                                           "turns": [{"id": "U", "status": "inProgress"}]}}
                with self.subTest(command=command, fast=fast), patch.object(sys, "argv", argv), \
                     patch.object(ca, "Client", return_value=client), patch.object(ca.Run, "loop"):
                    ca.main()
                if command != "attach":
                    self.assertEqual(client.calls[-1][1].get("serviceTierForTurn"), "priority" if fast else None)
                    self.assertNotIn("serviceTier", client.calls[-1][1])

    def test_sandbox_settings(self):
        for sandbox in ("read-only", "workspace-write", "danger-full-access"):
            with self.subTest(sandbox=sandbox):
                reviewer = "auto_review" if sandbox == "workspace-write" else "user"
                self.c.request = Mock(return_value={"approvalsReviewer": reviewer})
                ca.start_thread(self.c, ".", sandbox, "model-a")
                self.c.request.assert_called_once()
                method, params = self.c.request.call_args.args
                self.assertEqual(method, "thread/start")
                self.assertIn("Do not spawn", params["developerInstructions"])
                expected = {"cwd": os.getcwd(), "sandbox": sandbox, "model": "model-a", "approvalPolicy": "never",
                            "developerInstructions": params["developerInstructions"]}
                if sandbox == "workspace-write":
                    expected.update(approvalPolicy="on-request", approvalsReviewer="auto_review",
                                    config={"sandbox_workspace_write": {"network_access": True}})
                self.assertEqual(params, expected)

    def test_review_fallback_keeps_network(self):
        for first in (SystemExit("thread/start failed: invalid approvalsReviewer"),
                      SystemExit("thread/start failed: auto_review unavailable"),
                      {"approvalsReviewer": "user", "thread": {"id": "unused"}}):
            with self.subTest(first=first):
                fallback = {"approvalsReviewer": "user", "thread": {"id": "T"}}
                self.c.request = Mock(side_effect=[first, fallback])
                self.assertEqual(ca.start_thread(self.c, ".", "workspace-write", None), fallback)
                initial, retry = self.c.request.call_args_list
                self.assertEqual(initial.args[1]["approvalsReviewer"], "auto_review")
                self.assertEqual(retry.args, ("thread/start", {**initial.args[1], "approvalPolicy": "never",
                                                               "approvalsReviewer": "user"}))
                self.assertTrue(retry.args[1]["config"]["sandbox_workspace_write"]["network_access"])
                self.assertEqual(self.events[-1]["type"], "commentary")
                self.assertIn("escalation disabled", self.events[-1]["text"])

    def test_unrelated_thread_start_error_does_not_retry(self):
        self.c.request = Mock(side_effect=SystemExit("thread/start failed: invalid model"))
        with self.assertRaisesRegex(SystemExit, "invalid model"):
            ca.start_thread(self.c, ".", "workspace-write", None)
        self.c.request.assert_called_once()

    def test_background_request_replies(self):
        client = ca.Client.__new__(ca.Client)
        legacy = {"decision": {"denied": {"rejection": "No manual approvals in background runs"}}}
        replies = {
            "item/commandExecution/requestApproval": {"decision": "decline"},
            "item/fileChange/requestApproval": {"decision": "decline"},
            "item/permissions/requestApproval": {"permissions": {}, "scope": "turn"},
            "item/tool/requestUserInput": {"answers": {}},
            "mcpServer/elicitation/request": {"action": "decline", "content": None, "_meta": None},
            "execCommandApproval": legacy,
            "applyPatchApproval": legacy,
        }
        for method, result in replies.items():
            with self.subTest(method=method):
                client._send = Mock()
                params = {"command": ["echo", "hello"]} if method == "execCommandApproval" else {"reason": "hello"}
                client.handle({"id": "r", "method": method, "params": params}, None)
                client._send.assert_called_once_with({"id": "r", "result": result})
                self.assertEqual(self.events[-1]["type"], "commentary")
                self.assertIn(method, self.events[-1]["text"])
                self.assertIn("hello", self.events[-1]["text"])

    def test_unsupported_requests_get_method_not_found(self):
        client = ca.Client.__new__(ca.Client)
        for method in ("item/tool/call", "account/chatgptAuthTokens/refresh", "attestation/generate", "unknown"):
            with self.subTest(method=method):
                client._send = Mock()
                client.handle({"id": 42, "method": method}, None)
                reply, = client._send.call_args.args
                self.assertEqual(reply["id"], 42)
                self.assertNotIn("result", reply)
                self.assertEqual(reply["error"]["code"], -32601)
                self.assertIn(method, self.events[-1]["text"])

    def test_auto_review_progress_and_interruption(self):
        self.run.set_turn("U1")
        for status in ("started", "approved", "denied"):
            method = "item/autoApprovalReview/" + ("started" if status == "started" else "completed")
            review = {"status": "inProgress" if status == "started" else status,
                      "rationale": "outside workspace" if status == "denied" else None}
            self.run.on_event(note(method, turnId="U1", review=review, action={"type": "command", "command": "cmd"}))
            self.assertEqual(self.events[-1]["type"], "commentary")
            self.assertIn(f"auto-review {status} · cmd", self.events[-1]["text"])
        self.run.on_event(note("guardianWarning", message="Repeated denials"))
        self.assertIn("Repeated denials", self.events[-1]["text"])
        self.run.on_event(note("turn/completed", turn={"id": "U1", "status": "interrupted"}))
        self.assertEqual((self.run.status, self.run.error), ("failed", "auto-review denied · cmd (outside workspace)"))

    def test_our_stall_interrupt_is_not_blamed_on_an_earlier_denial(self):
        self.run.set_turn("U1")
        self.run.on_event(note("item/autoApprovalReview/completed", turnId="U1", review={"status": "denied"},
                               action={"type": "networkAccess", "target": "example.org"}))
        self.run.stall(600)
        self.run.turn_ended({"status": "interrupted"})
        self.assertFalse(self.run.done)  # recovers: continues the thread
        self.assertEqual([call[0] for call in self.c.calls], ["turn/interrupt", "turn/start"])

    def test_denial_does_not_fail_a_completed_turn(self):
        self.run.set_turn("U1")
        self.run.on_event(note("item/autoApprovalReview/completed", turnId="U1", review={"status": "denied"}))
        self.run.turn_ended({"status": "completed"})
        self.assertEqual((self.run.status, self.run.error), ("completed", ""))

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
        self.run.on_event(note("item/autoApprovalReview/completed", turnId="U1", review={"status": "denied"}))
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
