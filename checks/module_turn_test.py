"""Offline protocol fixtures. Never start a CLI or open a user conversation."""
import asyncio
from contextlib import nullcontext
import json
import os
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch
from uuid import UUID, uuid4

mod = runpy.run_path(str(Path(__file__).resolve().parents[1] / "module_turn.py"))


def canonical(value):
    return str(UUID(value)) if isinstance(value, str) and len(value) == 36 else None


class Protocol(unittest.TestCase):
    def watch(self, root, native=True, **extra):
        self.now = 0
        self.updates = []
        req = dict(round=2, model="gemini-4-neon-high", timeout_seconds=900, directWrite=native,
                   watch={"files": ["out.txt", "sub/two.txt"], "limit": 2700})
        return mod["FileProgress"](Path(root), {**req, **extra}, lambda: self.now, self.updates.append)

    def test_watch_rejects_wrong_scope_and_model(self):
        with tempfile.TemporaryDirectory() as root:
            for args in (dict(round=1), dict(model="gemini-helium-high"), dict(timeout_seconds=60),
                         dict(watch={"files": ["../a"], "limit": 2700}),
                         dict(watch={"files": [], "limit": 2700}),
                         dict(watch={"files": ["out.txt"], "limit": 3600})):
                with self.assertRaises(ValueError):
                    self.watch(root, **args)

    def test_watch_only_changed_contents_extend_deadline(self):
        with tempfile.TemporaryDirectory() as root:
            out = Path(root) / "out.txt"
            out.write_bytes(b"old")
            watcher = self.watch(root)
            self.now = 815
            out.touch()
            (Path(root) / "log").write_text("noise")
            watcher.scan()
            out.write_bytes(b"")
            watcher.scan()
            out.write_bytes(b"old")
            watcher.scan()
            self.assertEqual(watcher.deadline, 900)
            self.assertFalse(self.updates)
            self.now = 840
            out.write_bytes(b"new")
            watcher.scan()
            self.assertEqual(watcher.deadline, 1440)
            self.assertEqual(self.updates[-1]["kind"], "written")
            self.now = 1410
            out.write_bytes(b"old")
            watcher.scan()
            out.write_bytes(b"new")
            watcher.scan()
            self.assertEqual(watcher.remaining(), 30)
            self.now = 1440
            out.write_bytes(b"too late")
            watcher.scan()
            self.assertEqual(watcher.remaining(), 0)
            self.assertEqual(len(self.updates), 1)

    def test_watch_45_minute_ceiling_and_hard_link(self):
        with tempfile.TemporaryDirectory() as root:
            watcher = self.watch(root)
            out = Path(root) / "out.txt"
            other = Path(root) / "other.txt"
            other.write_bytes(b"not in scope")
            try:
                os.link(other, out)
            except PermissionError:
                pass  # Some Windows sandboxes forbid creating hard links.
            else:
                self.now = 780
                watcher.scan()
                self.assertEqual(watcher.deadline, 900)
                out.unlink()
            for i, expected in [(810, 1410), (1270, 1870), (1800, 2400), (2330, 2700), (2699, 2700)]:
                self.now = i
                out.write_text(str(i))
                watcher.scan()
                self.assertEqual(watcher.deadline, expected)
            self.now = 2700
            self.assertEqual(watcher.remaining(), 0)
            self.assertTrue(all(event["file"] == "out.txt" for event in self.updates))

    def test_watch_partial_delivery_not_thinking_or_repeats(self):
        with tempfile.TemporaryDirectory() as root:
            watcher = self.watch(root, False)
            self.now = 801
            def step(text, kind="model_response"):
                watcher.observe({"event": "step_update", "step_update": {"step_type": kind, "text": text}})
            prefix = '{"files":[{"path":"out.txt","content":"'
            step(prefix + "thinking", "thinking")
            step(prefix + "tool", "tool")
            step("已完成所有工作")
            step(prefix.replace("out.txt", "elsewhere") + "abc")
            self.assertEqual(watcher.deadline, 900)
            step(prefix + "first")
            self.assertEqual(watcher.deadline, 1401)
            self.assertEqual(self.updates[-1]["kind"], "generating")
            self.now = 1300
            step(prefix + "first")
            self.assertEqual(watcher.deadline, 1401)
            watcher.observe({"event": "delta", "delta": {"text": " and more"}})
            self.assertEqual(watcher.deadline, 1900)
            self.now = 1800
            step(prefix + 'first and more"},{"path":"sub/two.txt","content":"new"}]}')
            self.assertEqual(self.updates[-1]["file"], "sub/two.txt")
            self.assertEqual(watcher.deadline, 2400)
            self.assertFalse(list(Path(root).iterdir()))

    def test_stream_coalesces_deltas_and_accounts_for_last_arrival_only(self):
        with tempfile.TemporaryDirectory() as root:
            watcher = self.watch(root, False)
            prefix = '{"files":[{"path":"out.txt","content":"'
            def send(kind, text):
                watcher.observe({"event": kind, kind: {"text": text}})
            self.now = 800.4
            with patch.object(watcher, "read_files", wraps=watcher.read_files) as read:
                send("assistant", prefix + "a")
                for _ in range(1000):
                    send("assistant", prefix + "a")
                self.assertEqual(read.call_count, 1)
                self.now = 801.1
                for _ in range(1000):
                    send("delta", "b")
                self.assertEqual(read.call_count, 1)
                self.now = 1260
                send("assistant", prefix + "a" + "b" * 1000)
                watcher.scan()
                self.assertEqual(read.call_count, 2)
                self.assertEqual(watcher.lengths["out.txt"], 1001)
                self.assertEqual(watcher.deadline, 1401)
                self.assertFalse(watcher.chunks)
                self.now = 1401
                send("delta", "too late")
                self.assertEqual(watcher.remaining(), 0)

    def test_flags(self):
        option = mod["resume_option"]
        self.assertEqual(option("  -r, --resume ID\r\n"), "--resume")
        self.assertEqual(option("  --resume\n  --conversation=ID\n"), "--conversation")
        with self.assertRaises(ValueError):
            option("--continue most recent\n--resume-last\n -r alias for --resume")

    def test_metadata(self):
        token = mod["token_usage"]
        self.assertEqual(token({"usageMetadata": {"promptTokenCount": 90,
                         "cachedContentTokenCount": 0, "candidatesTokenCount": 3}}),
                         {"input_tokens": 90, "cached_input_tokens": 0, "output_tokens": 3})
        self.assertEqual(token({"usage_metadata": {"prompt_token_count": 80,
                         "cached_content_token_count": 70}}),
                         {"input_tokens": 80, "cached_input_tokens": 70})
        self.assertEqual(token({"usage": {"prompt_tokens": 44,
                         "prompt_tokens_details": {"cached_tokens": 30}}}),
                         {"input_tokens": 44, "cached_input_tokens": 30})
        for bad in (-1, True, 50, "0", 3.5, None):
            self.assertEqual(token({"usage": {"input_tokens": 10, "cached_input_tokens": bad}}),
                             {"input_tokens": 10})
        self.assertIsNone(token({"usage": {"input_tokens": 5, "prompt_tokens": 4,
                                           "cached_input_tokens": 3}}))
        self.assertIsNone(token({"response": {"usage": {"promptTokenCount": 1}}}))

    def test_private_log_and_events(self):
        first, other = str(uuid4()), str(uuid4())
        with tempfile.TemporaryDirectory() as root:
            log = Path(root) / "turn.log"

            def read(*events):
                raw = b"\n".join(json.dumps(obj).encode() for obj in events)
                return mod["turn_metadata"]({"canonical_thread_id": canonical}, raw, log)

            result = {"event": "result", "result": {"response": json.dumps({
                "conversation_id": other, "usage": {"input_tokens": 10}})}}
            self.assertEqual(read(result), (None, None))
            log.write_text(f"I1219 16:29:39.418619 1 session.go:221] Print mode: conversation={first}, sending message\n",
                           encoding="utf-8")
            self.assertEqual(read(result), (first, None))
            self.assertEqual(read({"event": "init", "conversationId": other}, result)[0], None)
            self.assertEqual(read({"event": "init", "init": {"conversationID": first}}, result)[0], first)
            event = {"event": "result", "usage": {"input_tokens": 100, "cached_input_tokens": 20}}
            self.assertEqual(read(event, result), (first, None))
            self.assertEqual(read(event, event)[1], event["usage"])

    def test_resume_after_update(self):
        conversation = str(uuid4())
        with tempfile.TemporaryDirectory() as root, patch("subprocess.run") as help_call:
            here = Path(root)
            (here / "launch.json").write_text("{}", encoding="utf-8")
            exe = here / "fake.exe"
            exe.write_bytes(b"1")
            help_call.return_value.stdout = b""
            help_call.return_value.stderr = b"  --conversation ID\n"
            calls = []

            async def simulate(target, command, payload, cwd, limit):
                calls.append(command)
                receipt = {"event": "result", "result": {"conversation_id": conversation,
                           "usageMetadata": {"promptTokenCount": 20, "cachedContentTokenCount": 5}}}
                return 0, json.dumps(receipt).encode(), b"", False

            api = dict(HERE=here, MAX_TIMEOUT=900, is_nested=lambda: False, project_dir=Path,
                       canonical_thread_id=canonical, delegation_lock=nullcontext, child_environment=lambda _: {},
                       cli_command=lambda *args: ([str(exe), "--sandbox"], b""), run_process=simulate,
                       parse_events=lambda *_: ("ok", None, True, [], None, False, {}))
            req = dict(round=1, model="test-high", effort="high", prompt="test", cwd=root, timeout_seconds=60)
            class Busy(Exception):
                pass
            def held():
                raise Busy
            refused = asyncio.run(mod["turn"]({**api, "Busy": Busy, "delegation_lock": held}, req))
            self.assertEqual(refused["status"], "delegation_blocked")
            self.assertEqual(calls, [])
            self.assertEqual(help_call.call_count, 0)
            first = asyncio.run(mod["turn"](api, req))
            self.assertFalse(first["resumed"])
            req.update(round=2, conversation=conversation, cliProfile=first["cliProfile"])
            second = asyncio.run(mod["turn"](api, req))
            self.assertTrue(second["resumed"])
            self.assertIn("--conversation=" + conversation, calls[-1])
            self.assertEqual(second["usage"]["cached_input_tokens"], 5)
            self.assertEqual(help_call.call_count, 1)
            exe.write_bytes(b"2.0")
            help_call.return_value.stderr = b"--resume\n"
            req.update(round=3)
            asyncio.run(mod["turn"](api, req))
            self.assertIn("--resume=" + conversation, calls[-1])
            self.assertEqual(help_call.call_count, 2)
            help_call.return_value.stderr = b"--continue\n"
            with self.assertRaises(ValueError):
                asyncio.run(mod["turn"](api, req))
            self.assertEqual(len(calls), 3)
            self.assertTrue(all("--sandbox" in args and "--continue" not in args for args in calls))


if __name__ == "__main__":
    unittest.main()
