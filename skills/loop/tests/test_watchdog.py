import sys
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import watchdog


class DecideTest(unittest.TestCase):
    def test_message_id_changes_each_three_minute_slot(self):
        with patch.object(watchdog.subprocess, "run") as run:
            run.return_value.returncode = 0
            first = watchdog.send_prompt("ses_test", "same", now=180)
            self.assertEqual(first, watchdog.send_prompt("ses_test", "same", now=359))
            self.assertNotEqual(first, watchdog.send_prompt("ses_test", "same", now=360))

    def test_quiet_keeps_asked_and_resets_idle(self):
        prompt, state = watchdog.decide("QUIET", {"idle": 1, "asked": "q?"})
        self.assertIsNone(prompt)
        self.assertEqual(state, {"idle": 0, "asked": "q?"})

    def test_wake_needs_two_in_a_row(self):
        prompt, state = watchdog.decide("WAKE do the thing", {"idle": 0, "asked": "q?"})
        self.assertIsNone(prompt)
        self.assertEqual(state, {"idle": 1, "asked": ""})
        prompt, state = watchdog.decide("WAKE do the thing", state)
        self.assertEqual(prompt, "Loop watchdog: do the thing")
        self.assertEqual(state, {"idle": 0, "asked": ""})

    def test_ask_once_per_question(self):
        prompt, state = watchdog.decide("ASK which one?", {"idle": 3, "asked": ""})
        self.assertEqual(prompt, "Loop watchdog: the loop waits for the human. "
                                 "Ask them this question plainly and stop: which one?")
        self.assertEqual(state, {"idle": 0, "asked": "which one?"})
        prompt, again = watchdog.decide("ASK which one?", state)
        self.assertIsNone(prompt)
        self.assertEqual(again, state)


class MainTest(unittest.TestCase):
    def run_main(self, root, tick_text, sent):
        return watchdog.main(
            ["--root", str(root), "--session", "ses_test"],
            tick_fn=lambda: tick_text,
            send_fn=lambda prompt: sent.append(prompt) or "msg_watchdog_test")

    def test_second_wake_sends_and_persists_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "loop").mkdir()
            sent = []
            self.assertEqual(self.run_main(root, "WAKE next line", sent), 0)
            self.assertEqual(sent, [])
            self.assertEqual(self.run_main(root, "WAKE next line", sent), 0)
            self.assertEqual(sent, ["Loop watchdog: next line"])
            import json
            state = json.loads((root / "loop" / ".watchdog.json").read_text())
            self.assertEqual(state["idle"], 0)
            self.assertEqual(len(state["sent"]), 1)
            self.run_main(root, "WAKE next line", sent)
            self.run_main(root, "WAKE next line", sent)
            self.assertEqual(len(sent), 1)

    def test_new_cycle_mtime_allows_new_wake(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cycles = root / "loop" / "cycles"
            cycles.mkdir(parents=True)
            cycle = cycles / "09.md"
            cycle.write_text("first")
            sent = []
            for _ in range(2):
                self.run_main(root, "WAKE next line", sent)
            cycle.write_text("changed")
            for _ in range(2):
                self.run_main(root, "WAKE next line", sent)
            self.assertEqual(len(sent), 2)

    def test_send_failure_keeps_state_and_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "loop").mkdir()
            (root / "loop" / ".watchdog.json").write_text('{"idle": 1, "asked": ""}')

            def boom(_prompt):
                raise RuntimeError("api down")

            code = watchdog.main(["--root", str(root), "--session", "ses_test"],
                                 tick_fn=lambda: "WAKE next line", send_fn=boom)
            self.assertEqual(code, 1)
            self.assertIn('"idle": 1', (root / "loop" / ".watchdog.json").read_text())

    def test_tick_failure_fails_without_send(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "loop").mkdir()
            sent = []
            code = watchdog.main(["--root", str(root), "--session", "ses_test"],
                                 tick_fn=lambda: (_ for _ in ()).throw(RuntimeError("tick boom")),
                                 send_fn=lambda prompt: sent.append(prompt))
            self.assertEqual(code, 1)
            self.assertEqual(sent, [])


if __name__ == "__main__":
    unittest.main()
