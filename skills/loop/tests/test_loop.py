"""Skill self-test: runs loop.py against a throwaway project dir."""
import json, os, shutil, subprocess, sys, tempfile, unittest
from pathlib import Path

KIT = Path(__file__).resolve().parents[1]


class LoopKit(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.root, True)

    def run_loop(self, *args):
        proc = subprocess.run([sys.executable, str(KIT / "loop.py"), *args], cwd=self.root, capture_output=True, text=True)
        return proc.returncode, (proc.stdout + proc.stderr).strip()

    def cycle(self, name):
        return self.root / "loop" / "cycles" / name

    def test_status_document_is_refreshed_on_commands_and_ticks(self):
        self.run_loop("init")
        self.close("00.md")
        self.project()
        code, output = self.run_loop("new")
        self.assertEqual(code, 0)
        self.assertTrue(output.endswith("Cycle 1 opened — dispatch its first line NOW (brief), do not end the turn"), output)
        path = self.cycle("01.md")
        path.write_text("""# Cycle 1
## 1 PROBLEM
- [x] problem
## 2 HYPOTHESES
- [x] picks
  Director's picks, verbatim: H3 → `n-demo`: change.
## 3 TESTS
- [ ] checks
## 4 RUN
- [ ] measures
  Started: `measure4.sh n-demo 3` (rows 2/9)
## 5 SELECT
- [ ] verdict
## 6 ROLLOUT
- [ ] deploy
## 7 RETRO
RESULT: accepted change — abcdef1
- [ ] retro
""")
        status_path = self.root / "results" / "c05" / ".measure.status.json"
        status_path.parent.mkdir(parents=True)
        status_path.write_text(json.dumps({"pid": os.getpid(), "what": "n-demo", "done": 3, "total": 9}))
        self.assertEqual(self.run_loop("tick")[0], 0)
        status = (self.root / "loop" / "STATUS.md").read_text()
        self.assertIn("▶ 3", status)
        self.assertIn("✓ 2", status)
        self.assertIn("n-demo", status)
        self.assertIn("2/9", status)
        self.assertIn("3/9", status)
        self.assertIn("abcdef1", status)
        self.assertNotIn("<accepted change", status)
        self.run_loop("status")
        self.assertEqual(status, (self.root / "loop" / "STATUS.md").read_text())

    def test_status_only_shows_completed_retro_results(self):
        self.run_loop("init")
        path = self.cycle("00.md")
        path.write_text("# Cycle 0\n## 0 HYGIENE\n- [x] check\n  Result: unrelated\n"
                        "## 7 RETRO\nRESULT: <accepted change> — <commit/path>\n- [ ] done\n")
        self.run_loop("tick")
        status = (self.root / "loop" / "STATUS.md").read_text()
        self.assertNotIn("unrelated", status)
        self.assertNotIn("<accepted change>", status)

    def close(self, name, only_stage=None):
        path, out, stage = self.cycle(name), [], 0
        for line in path.read_text(encoding="utf-8").splitlines():
            stage += line.startswith("## ")
            if only_stage in (None, stage):
                line = line.replace("- [ ]", "- [x]").replace("- [?]", "- [x]")
            if only_stage is None and line.startswith("RESULT:"):
                line = "RESULT: accepted change — loop/PROJECT.md"
            out.append(line)
        path.write_text("\n".join(out), encoding="utf-8")

    def test_init_opens_setup_and_waits_for_goal(self):
        code, _ = self.run_loop("init")
        self.assertEqual(code, 0)
        for name in ("PROJECT.md", "BACKLOG.md", "ARCHIVE.md", "cycles/00.md"):
            self.assertTrue((self.root / "loop" / name).exists(), name)
        self.assertTrue(self.run_loop("tick")[1].startswith("ASK "))
        self.assertNotEqual(self.run_loop("new")[0], 0)  # open cycle blocks the next one

    def test_stages_advance_and_cycle_rolls_over(self):
        self.run_loop("init")
        self.close("00.md", only_stage=1)
        self.assertIn("stage 2 METRICS", self.run_loop("status")[1])
        self.assertTrue(self.run_loop("tick")[1].startswith("WAKE"))
        self.close("00.md")
        self.assertIn("is closed", self.run_loop("tick")[1])
        self.assertEqual(self.run_loop("new")[0], 0)
        self.assertIn("cycle 01 | stage 1 PROBLEM", self.run_loop("status")[1])

    def test_scheduled_hygiene_and_cycle_snapshots(self):
        import csv
        self.run_loop("init")
        project = self.root / "loop" / "PROJECT.md"
        project.write_text("goal: a\nmetrics: m\nguards: safe\nmeasure: c\naccept: a\nbusy: echo 0\n")
        self.assertEqual(self.run_loop("lock")[0], 0)
        self.close("00.md")
        for n in range(1, 6):
            if n == 4:
                project.write_text(project.read_text().replace("guards: safe", "guards: unsafe"))
            code, output = self.run_loop("new")
            self.assertEqual(code, 0, output)
            text = self.cycle(f"{n:02d}.md").read_text()
            self.assertEqual("## 0 HYGIENE" in text, n in (3, 4))
            self.assertNotIn("health end", text)
            if n == 4:
                self.assertIn("guards_changed=+1", self.run_loop("brief")[1])
            self.close(f"{n:02d}.md")
        with (self.root / "loop" / "HEALTH.tsv").open() as f:
            rows = list(csv.DictReader(f, delimiter="\t"))
        self.assertEqual([r["cycle"] for r in rows], ["01", "02", "03", "04", "05"])
        self.assertIn("guards_changed=+0", self.run_loop("brief")[1])
        self.assertNotEqual(self.run_loop("health", "end", "05")[0], 0)

    def test_result_gate_and_two_blocker_escalation(self):
        self.run_loop("init")
        self.project()
        self.close("00.md")
        self.assertEqual(self.run_loop("new")[0], 0)
        self.close("01.md")
        path = self.cycle("01.md")
        valid = path.read_text()
        for bad in ("", "RESULT: nothing accepted — loop/PROJECT.md"):
            path.write_text(valid.replace("RESULT: accepted change — loop/PROJECT.md", bad))
            code, output = self.run_loop("new")
            self.assertNotEqual(code, 0)
            self.assertIn("needs a RETRO RESULT", output)
        # result types that shipped nothing need no artifact; an unknown type or an empty placeholder is still refused
        for free in ("RESULT: stopped early — stages 4-6 not run, nothing measured", "RESULT: stopped early", "RESULT: rejected — h1, h2 inside noise"):
            path.write_text(valid.replace("RESULT: accepted change — loop/PROJECT.md", free))
            self.assertEqual(self.run_loop("status")[0], 0)
        path.write_text(valid.replace("RESULT: accepted change — loop/PROJECT.md", "RESULT: <accepted change [name] | minimum result | removed blocker | stopped early | rejected> — <commit/path>"))
        self.assertIn("needs a RETRO RESULT", self.run_loop("new")[1])
        path.write_text(valid.replace("RESULT: accepted change — loop/PROJECT.md", "RESULT: stopped early — nothing measured"))
        self.assertEqual(self.run_loop("new")[0], 0)
        self.close("02.md")
        path = self.cycle("02.md")
        path.write_text(path.read_text().replace("RESULT: accepted change — loop/PROJECT.md", "RESULT: rejected — h1 inside noise"))
        self.assertNotIn("ESCALATE to human", self.run_loop("brief")[1])  # stopped early + rejected: one cycle without acceptance by the loop's own doing
        self.assertEqual(self.run_loop("new")[0], 0)
        self.close("03.md")
        path = self.cycle("03.md")
        valid = path.read_text()
        path.write_text(valid.replace("accepted change", "removed blocker"))
        self.assertIn("ESCALATE to human", self.run_loop("brief")[1])  # rejected, then removed blocker
        self.assertEqual(self.run_loop("new")[0], 0)
        self.close("04.md")
        path = self.cycle("04.md")
        path.write_text(path.read_text().replace("accepted change", "removed blocker"))
        self.assertIn("ESCALATE to human", self.run_loop("brief")[1])
        self.assertEqual(self.run_loop("new")[0], 0)

    def test_retro_malformed_artifact_warns_but_new_cycle_opens(self):
        # hard-rules #5: a shipped-kind RESULT with a malformed/missing artifact
        # warns in brief; only a missing RESULT line blocks `new`.
        self.run_loop("init")
        self.project()
        self.close("00.md")
        self.assertEqual(self.run_loop("new")[0], 0)
        self.close("01.md")
        path = self.cycle("01.md")
        path.write_text(path.read_text().replace(
            "RESULT: accepted change — loop/PROJECT.md",
            "RESULT: accepted change — loop/PROJECT.md — trailing prose"))
        self.assertIn("retro artifact warning", self.run_loop("brief")[1])
        self.assertEqual(self.run_loop("new")[0], 0)
        self.assertTrue(self.cycle("02.md").exists())

    def test_result_gate_accepts_named_change(self):
        self.run_loop("init")
        self.project()
        self.close("00.md")
        self.assertEqual(self.run_loop("new")[0], 0)
        self.close("01.md")
        path = self.cycle("01.md")
        path.write_text(path.read_text().replace(
            "RESULT: accepted change — loop/PROJECT.md",
            "RESULT: accepted change my-change — loop/PROJECT.md"))
        self.assertEqual(self.run_loop("new")[0], 0)

    def test_busy_command_silences_tick(self):
        self.run_loop("init")
        self.close("00.md", only_stage=1)
        project = self.root / "loop" / "PROJECT.md"
        text = "\n".join(line for line in project.read_text(encoding="utf-8").splitlines() if not line.startswith("busy:"))
        project.write_text(text + "\nbusy: echo 2\n", encoding="utf-8")
        self.assertEqual(self.run_loop("tick")[1], "QUIET")
        project.write_text(text + "\nbusy: echo 0\n", encoding="utf-8")
        self.assertTrue(self.run_loop("tick")[1].startswith("WAKE"))

    def project(self, busy="echo 0"):
        (self.root / "loop" / "PROJECT.md").write_text(f"goal: x\nmetrics: m\nmeasure: c\naccept: a\nbusy: {busy}\n", encoding="utf-8")

    def test_health_lock_drift_and_delta(self):
        import csv
        self.run_loop("init")
        project = self.root / "loop" / "PROJECT.md"
        project.write_text("goal: a\nmetrics: m\nguards: safe\nmeasure: c\naccept: a\nbusy: echo 0\n")
        self.assertEqual(self.run_loop("lock")[0], 0)
        lock = self.root / "loop" / "GOAL.lock"
        original = lock.read_text()
        self.assertNotEqual(self.run_loop("lock")[0], 0)
        self.assertEqual(lock.read_text(), original)
        self.assertEqual(self.run_loop("health", "start", "00")[0], 0)
        project.write_text(project.read_text().replace("guards: safe", "guards: unsafe"))
        self.assertNotEqual(self.run_loop("health", "end", "00")[0], 0)
        self.close("00.md")
        self.assertEqual(self.run_loop("new")[0], 0)
        with (self.root / "loop" / "HEALTH.tsv").open() as f:
            rows = list(csv.DictReader(f, delimiter="\t"))
        self.assertEqual([r["cycle"] for r in rows], ["00", "01"])
        self.assertEqual(rows[0]["drift_lines"], "0")
        self.assertGreater(int(rows[1]["drift_lines"]), 0)
        self.assertEqual(rows[1]["guards_changed"], "1")
        self.assertIn("health Δ", self.run_loop("brief")[1])
        before = (self.root / "loop" / "HEALTH.tsv").read_text()
        self.assertNotEqual(self.run_loop("health", "bad")[0], 0)
        self.assertEqual((self.root / "loop" / "HEALTH.tsv").read_text(), before)

    def test_driver_commits_the_files_it_writes(self):
        git = ["git", "-C", str(self.root), "-c", "user.name=T", "-c", "user.email=t@t"]
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        subprocess.run([*git, "config", "user.name", "T"], check=True)
        subprocess.run([*git, "config", "user.email", "t@t"], check=True)
        (self.root / "other.txt").write_text("base")
        subprocess.run([*git, "add", "other.txt"], check=True)
        subprocess.run([*git, "commit", "-qm", "base"], check=True)
        self.run_loop("init")
        self.close("00.md")
        self.project()
        (self.root / "other.txt").write_text("someone's work")
        (self.root / "staged.txt").write_text("someone's staged work")
        subprocess.run([*git, "add", "staged.txt"], check=True)
        self.assertEqual(self.run_loop("new")[0], 0)
        self.assertEqual(self.run_loop("note", "remark")[0], 0)
        status = subprocess.run([*git, "status", "--porcelain", "--untracked-files=all"], capture_output=True, text=True).stdout
        self.assertNotIn("cycles/01.md", status)   # a worker never meets the cycle file as untracked
        self.assertNotIn("HEALTH.tsv", status)
        self.assertNotIn("INBOX.md", status)
        self.assertIn(" M other.txt", status)       # others' work is neither committed nor staged
        self.assertIn("A  staged.txt", status)
        log = subprocess.run([*git, "log", "--name-only", "--format=%s"], capture_output=True, text=True).stdout
        self.assertNotIn("other.txt\n", log.split("base")[0])
        self.assertNotIn("staged.txt", log)

    def test_health_ownership_variants_and_inherited_metric(self):
        import json
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        (self.root / ".gitignore").write_text("ignored/\n")
        (self.root / "owned.txt").write_text("base")
        (self.root / "other.txt").write_text("base")
        subprocess.run(["git", "-C", str(self.root), "add", ".gitignore", "owned.txt", "other.txt"], check=True)
        subprocess.run(["git", "-C", str(self.root), "-c", "user.name=T", "-c", "user.email=t@t", "commit", "-qm", "base"], check=True)
        self.run_loop("init")
        project = self.root / "loop" / "PROJECT.md"
        project.write_text("goal: g\nmetrics: cost\nguards: safe\nmeasure: c\naccept: a\nbusy: echo 0\n"
                           "others' files: `other.txt`, `other-dir/`\n"
                           "variant: `variants/<name>/harness` and `variants/<name>/CHANGES.md`\n")
        self.assertEqual(self.run_loop("lock")[0], 0)
        (self.root / "owned.txt").write_text("own")
        (self.root / "other.txt").write_text("other")
        for folder in ("ignored", "other-dir"):
            (self.root / folder).mkdir()
            (self.root / folder / "x").write_text("x")
        for name in ("open", "archived", "orphan"):
            (self.root / "variants" / name / "harness").mkdir(parents=True)
        self.close("00.md")
        self.cycle("05.md").write_text("# cycle\n## 1 PROBLEM\n- [x] problem\n  Metric: cost\n"
            "## 2 HYPOTHESES\n- [ ] picks\n  Picks: P1 = cand 5 → `open`: change; P2 = cand 2 → `orphan`: change.\n")
        (self.root / "loop" / "ARCHIVE.md").write_text("- rejected archived\n")
        code, output = self.run_loop("health", "start", "05")
        self.assertEqual(code, 0, output)
        row = json.loads(output)
        self.assertEqual(row["dirty_files"], 1)
        self.assertEqual(row["others_dirty_files"], 1)
        self.assertEqual(row["others_untracked_files"], 1)
        self.assertEqual(row["orphan_variants"], 0)
        self.assertEqual(row["archived_variants"], 1)
        self.assertEqual(row["picked_metric_total"], 2)
        self.assertEqual(row["picked_metric_mismatch"], 0)
        self.assertEqual(row["archived_removable_candidates"], ["variants/archived"])

    def test_health_appends_to_legacy_header_without_corrupting_columns(self):
        import csv
        self.run_loop("init")
        self.project()
        path = self.root / "loop" / "HEALTH.tsv"
        path.write_text("cycle\tphase\tlines\n00\tstart\t10\n")
        self.close("00.md")
        self.assertEqual(self.run_loop("new")[0], 0)
        with path.open() as f:
            rows = list(csv.DictReader(f, delimiter="\t"))
        self.assertEqual(len(rows), 2)
        self.assertEqual(set(rows[1]), {"cycle", "phase", "lines"})

    def test_health_real_cycle_five_picks(self):
        import json
        self.run_loop("init")
        self.project()
        fixture = KIT / "tests" / "fixtures"
        shutil.copyfile(fixture / "metric-lock-05.md", self.root / "loop" / "GOAL.lock")
        shutil.copyfile(fixture / "metric-map-05.json", self.root / "loop" / "METRICS.json")
        self.cycle("05.md").write_text((KIT / "tests" / "fixtures" / "cycle-05.md").read_text())
        code, output = self.run_loop("health", "start", "05")
        self.assertEqual(code, 0, output)
        row = json.loads(output)
        self.assertEqual(row["picked_metric_total"], 3)
        self.assertEqual(row["picked_metric_mismatch"], 0)
        self.assertEqual(row["picked_metric_unknown"], 0)

    def test_metric_identifiers_parameters_and_unknown(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("loop_driver", KIT / "loop.py")
        driver = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(driver)
        registry = {
            "locked": [{"text": "locked text", "id": "cost", "min": {"rounds": 3}, "equals": {"scope": "all"}}],
            "picked": [
                {"text": "good", "id": "cost", "min": {"rounds": 4}, "equals": {"scope": "all"}},
                {"text": "bad rounds", "id": "cost", "min": {"rounds": 2}, "equals": {"scope": "all"}},
                {"text": "bad scope", "id": "cost", "min": {"rounds": 3}, "equals": {"scope": "other"}},
                {"text": "other id", "id": "quality", "min": {}, "equals": {}},
                {"text": "missing parameter", "id": "cost", "min": {}, "equals": {"scope": "all"}},
            ]}
        compare = driver.compare_picked_metrics
        self.assertEqual(compare(["good", "bad rounds", "bad scope", "other id", "missing parameter", "unrecognized"], ["locked text"], registry), (3, 2))
        self.assertEqual(compare(["good"], ["changed lock"], registry), (0, 1))
        self.assertEqual(compare(["good"], ["locked text"], {}), (0, 1))

    def test_question_is_relayed_and_names_blocked_line(self):
        self.run_loop("init")
        out = self.run_loop("tick")[1]
        self.assertTrue(out.startswith("ASK "), out)
        self.assertIn("blocked until answered", out)
        status = self.run_loop("status")[1]
        self.assertIn("[?]", status)
        self.assertIn("[ ]", status)

    def test_busy_failure_is_not_idle(self):
        self.run_loop("init")
        self.close("00.md")
        self.run_loop("new")
        for bad in ("exit 1", "printf '0 running, 2 queued'", "echo"):
            self.project(bad)
            out = self.run_loop("tick")[1]
            self.assertIn("`busy` command", out, bad)

    def test_placeholders_block_cycle_work(self):
        self.run_loop("init")
        self.close("00.md")
        self.run_loop("new")
        self.assertIn("unfilled", self.run_loop("tick")[1])
        self.project()
        self.assertIn("stage 1 PROBLEM", self.run_loop("tick")[1])

    def test_nested_checkbox_and_dropped_mark(self):
        self.run_loop("init")
        self.project()
        self.cycle("00.md").write_text("# c\n\n## 1 A\n- [x] outer\n  - [ ] nested\n- [-] dropped\n\n### 2 B\n- [ ] later\n", encoding="utf-8")
        self.assertIn("stage 1 A", self.run_loop("status")[1])
        self.assertIn("nested", self.run_loop("status")[1])
        self.cycle("00.md").write_text("# c\n\n## 1 A\n- [x] outer\n  - [x] nested\n- [-] dropped\n\n### 2 B\n- [ ] later\n", encoding="utf-8")
        self.assertIn("stage 2 B", self.run_loop("status")[1])

    def test_checkbox_without_stage_is_an_error(self):
        self.run_loop("init")
        self.cycle("00.md").write_text("# 1 GOAL\n- [?] goal\n", encoding="utf-8")
        self.assertNotEqual(self.run_loop("status")[0], 0)

    def test_numbering_past_99_and_foreign_files(self):
        self.run_loop("init")
        self.project()
        self.cycle("00.md").unlink()
        for name in ("99.md", "100.md", "99-notes.md"):
            self.cycle(name).write_text("# c\n## 1 A\n- [x] done\n## 7 RETRO\nRESULT: minimum result — loop/PROJECT.md\n", encoding="utf-8")
        code, out = self.run_loop("new")
        self.assertEqual(code, 0, out)
        self.assertTrue(self.cycle("101.md").exists())
        self.assertIn("RESULT: minimum result", self.cycle("100.md").read_text(encoding="utf-8"))

    def test_stop_file_silences_tick(self):
        self.run_loop("init")
        self.project()
        self.close("00.md", only_stage=1)
        (self.root / "loop" / "STOP").write_text("", encoding="utf-8")
        self.assertTrue(self.run_loop("tick")[1].startswith("QUIET"))

    def test_setup_reopened_goes_first(self):
        self.run_loop("init")
        self.project()
        self.cycle("00.md").unlink()
        self.cycle("03.md").write_text("# c\n## 1 PROBLEM\n- [ ] p\n", encoding="utf-8")
        self.assertIn("cycle 03", self.run_loop("status")[1])
        self.assertEqual(self.run_loop("setup")[0], 0)
        self.assertIn("cycle 00 | stage 1 GOAL", self.run_loop("status")[1])
        self.assertEqual(self.run_loop("setup")[0], 0)  # goal changed: old setup kept beside
        self.assertTrue(self.cycle("setup-old-1.md").exists())

    def test_subfolder_and_root_flag_find_the_project(self):
        self.run_loop("init")
        self.project()
        self.close("00.md")
        sub = self.root / "src"
        sub.mkdir()
        proc = subprocess.run([sys.executable, str(KIT / "loop.py"), "tick"], cwd=sub, capture_output=True, text=True)
        self.assertIn(f"--root {self.root}", proc.stdout)
        self.assertFalse((sub / "loop").exists())
        proc = subprocess.run([sys.executable, str(KIT / "loop.py"), "--root", str(self.root), "tick"], cwd="/", capture_output=True, text=True)
        self.assertIn(f"--root {self.root} new", proc.stdout)

    def test_deleted_keys_and_blank_busy_block(self):
        self.run_loop("init")
        self.close("00.md")
        self.run_loop("new")
        (self.root / "loop" / "PROJECT.md").write_text("goal: x\nbusy:\n", encoding="utf-8")
        self.assertIn("busy", self.run_loop("tick")[1])
        self.assertTrue(self.run_loop("tick")[1].startswith("WAKE"))
        (self.root / "loop" / "PROJECT.md").write_text("goal: x\nbusy: echo 0\n", encoding="utf-8")
        self.assertIn("unfilled", self.run_loop("tick")[1])

    def test_truncated_cycle_and_stop_before_busy(self):
        self.run_loop("init")
        self.project("exit 1")
        (self.root / "loop" / "STOP").write_text("", encoding="utf-8")
        self.assertTrue(self.run_loop("tick")[1].startswith("QUIET"))
        (self.root / "loop" / "STOP").unlink()
        self.cycle("00.md").write_text("# Cycle 0\n", encoding="utf-8")
        self.assertNotEqual(self.run_loop("new")[0], 0)

    def test_inbox_goes_before_everything(self):
        self.run_loop("init")
        self.project("echo 3")
        self.close("00.md", only_stage=1)
        inbox = self.root / "loop" / "INBOX.md"
        self.assertEqual(self.run_loop("tick")[1], "QUIET")
        inbox.write_text("# Inbox\nstop testing variant B, it is unsafe\n", encoding="utf-8")
        out = self.run_loop("tick")[1]
        self.assertTrue(out.startswith("WAKE 1 remark"), out)
        self.assertIn("[inbox]", self.run_loop("status")[1])
        inbox.write_text("# Inbox\n- [x] stop testing variant B: dropped\n", encoding="utf-8")
        self.assertEqual(self.run_loop("tick")[1], "QUIET")

    def test_background_finish_wakes_once(self):
        import json, os, time
        self.run_loop("init")
        self.project()
        self.close("00.md", only_stage=1)
        folder = self.root / "results" / "c05"
        folder.mkdir(parents=True)
        status = folder / ".measure.status.json"

        def write(pid, done):
            status.write_text(json.dumps({"what": "measure4 x 3", "pid": pid, "done": done, "total": 3,
                                          "started": time.time() - 60, "updated": time.time(), "eta_sec": 0}))
        write(os.getpid(), 1)
        out = self.run_loop("tick")[1]
        self.assertNotIn("Loop watchdog:", out)
        proc = subprocess.Popen([sys.executable, "-c", "pass"])
        proc.wait()
        write(proc.pid, 3)
        self.assertEqual(self.run_loop("tick")[1], "WAKE Loop watchdog: measure4 x 3 finished, rows 3")
        self.assertNotIn("Loop watchdog:", self.run_loop("tick")[1])

    def test_live_status_is_busy_and_later_note_replaces_old_line(self):
        import json, os
        self.run_loop("init")
        self.project()
        self.close("00.md", only_stage=1)
        folder = self.root / "results" / "x"
        folder.mkdir(parents=True)
        status = folder / ".measure.status.json"
        status.write_text(json.dumps({"what": "work", "pid": os.getpid()}))
        self.assertEqual(self.run_loop("tick")[1], "QUIET")
        status.unlink()
        self.close("00.md")
        cycle = self.cycle("01.md")
        cycle.write_text("## 3 TESTS\n- [ ] old task\n## 4 RUN\n- [x] later work\n- [ ] next\n")
        out = self.run_loop("tick")[1]
        self.assertIn("stage 4 RUN", out)
        self.assertNotIn("old task", out)

    def test_worker_lease_busy_stale_and_dead(self):
        import time
        self.run_loop("init")
        self.project()
        self.close("00.md", only_stage=1)
        folder = self.root / "loop" / ".workers"
        folder.mkdir()
        lease = folder / "worker.json"
        def write(pid, updated, count=1):
            lease.write_text(json.dumps({"pid": pid, "updated": updated, "count": count}))
        write(os.getpid(), time.time())
        self.assertEqual(self.run_loop("tick")[1], "QUIET")
        write(os.getpid(), time.time() - 100)
        self.assertTrue(self.run_loop("tick")[1].startswith("WAKE"))
        child = subprocess.Popen([sys.executable, "-c", "pass"])
        child.wait()
        write(child.pid, time.time())
        self.assertTrue(self.run_loop("tick")[1].startswith("WAKE"))

    def test_background_stale_without_live_sighting_stays_quiet(self):
        import json, time
        self.run_loop("init")
        self.project()
        self.close("00.md", only_stage=1)
        folder = self.root / "results" / "c05"
        folder.mkdir(parents=True)
        proc = subprocess.Popen([sys.executable, "-c", "pass"])
        proc.wait()
        (folder / ".measure.status.json").write_text(json.dumps(
            {"what": "measure4 old 3", "pid": proc.pid, "done": 3, "total": 3,
             "started": time.time() - 9999, "updated": time.time() - 9999}))
        self.assertNotIn("Loop watchdog:", self.run_loop("tick")[1])

    def test_director_commands(self):
        self.run_loop("init")
        self.project()
        self.close("00.md", only_stage=1)
        self.assertIn("You direct this loop", self.run_loop("brief")[1])
        second = self.run_loop("brief")[1]
        self.assertIn("cycle 00", second)
        self.assertNotIn("You direct this loop", second)  # rules not reprinted within the hour
        self.assertIn("director rules unchanged", second)
        self.assertIn("You direct this loop", self.run_loop("brief", "full")[1])
        self.run_loop("stop", "human", "asked")
        self.assertIn("PAUSED", self.run_loop("status")[1])
        self.assertTrue(self.run_loop("tick")[1].startswith("QUIET"))
        self.run_loop("go")
        self.assertTrue(self.run_loop("tick")[1].startswith("WAKE"))
        self.run_loop("note", "drop", "variant", "B")
        self.assertIn("[inbox] drop variant B", self.run_loop("status")[1])

    def test_stall_escalates(self):
        self.run_loop("init")
        self.project()
        self.close("00.md", only_stage=1)
        outs = [self.run_loop("tick")[1] for _ in range(6)]
        self.assertNotIn("woken", outs[0])
        self.assertIn("woken 6 times", outs[-1])

    def driver(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("loop_driver", KIT / "loop.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def test_measurement_key_and_backlog_queue_in_status(self):
        self.run_loop("init")
        backlog = self.root / "loop" / "BACKLOG.md"
        self.assertIn("rank", backlog.read_text())  # seeded queue format hint
        self.assertEqual(self.driver().backlog_queue(backlog.read_text()), [])  # hint is not an item
        self.project()  # legacy adapter: no measurement key, shown incomplete, not blocked
        self.assertIn("measure-key: incomplete", self.run_loop("status")[1])
        (self.root / "loop" / "PROJECT.md").write_text(
            "goal: x\nmetrics: m\nmeasure: bench --json\nmetric_name: p95\nmeasure_parse: p95\n"
            "direction: minimize\naccept: a\nbusy: echo 0\n", encoding="utf-8")
        self.assertIn("measure-key: metric=p95 parse=p95 direction=minimize cmd=bench --json",
                      self.run_loop("status")[1])
        backlog.write_text("# Backlog\n- rank 2 · status: queued · second problem\n"
                           "- rank 1 · status: done · finished problem\n- a plain legacy line\n", encoding="utf-8")
        self.assertIn("backlog next: #2", self.run_loop("status")[1])
        self.assertIn("second problem", self.run_loop("brief")[1])
        (self.root / "loop" / "PROJECT.md").write_text(
            (self.root / "loop" / "PROJECT.md").read_text().replace("minimize", "sideways"), encoding="utf-8")
        self.assertIn("measure-key: incomplete: missing direction", self.run_loop("status")[1])

    def test_scope_queue_and_near_miss_helpers(self):
        driver = self.driver()
        self.assertEqual([i["rank"] for i in driver.backlog_queue(
            "- rank 3 · status: queued · c\n- rank 1 · status: dropped · a\nplain\n")], [1, 3])
        self.assertEqual(driver.parse_scopes(
            "## 2 HYPOTHESES\n- [x] picks scope: `src/a.py`, `src/api/`\n## 3 TESTS\nscope: `src/b.py`\n"),
            ["src/a.py", "src/api/"])  # scope counts in stage 2 only
        self.assertEqual(driver.parse_scopes("## 2 HYPOTHESES\n- [ ] picks scope: `<path>`\n"), [])
        self.assertEqual(driver.scope_violations(
            ["src/api/", "src/a.py", "variants/*/x.py"],
            ["src/api/u.py", "src/a.py", "src/b.py", "variants/v1/x.py", "variants/v1/y.py"]),
            ["src/b.py", "variants/v1/y.py"])
        self.assertEqual(driver.near_miss_count("# NEAR_MISS hint\n- NEAR_MISS: a — within noise\n- rejected b\n"), 1)
        mk = driver.measurement_key("metric_name: p95\nmeasure: bench\ndirection: sideways\nmeasure_parse: p95\n")
        self.assertEqual(mk["missing"], ["direction"])
        self.assertEqual(mk["invalid_direction"], "sideways")

    def test_health_flags_out_of_scope_and_counts_near_miss(self):
        import json
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        (self.root / "owned.txt").write_text("base")
        (self.root / "out.txt").write_text("base")
        subprocess.run(["git", "-C", str(self.root), "add", "owned.txt", "out.txt"], check=True)
        subprocess.run(["git", "-C", str(self.root), "-c", "user.name=T", "-c", "user.email=t@t",
                        "commit", "-qm", "base"], check=True)
        self.run_loop("init")
        (self.root / "loop" / "PROJECT.md").write_text(
            "goal: g\nmetrics: p95\nmeasure: bench --json\nmetric_name: p95\nmeasure_parse: p95\n"
            "direction: minimize\nguards: safe\naccept: a\nbusy: echo 0\n", encoding="utf-8")
        self.cycle("05.md").write_text(
            "# Cycle 5\n## 1 PROBLEM\n- [ ] problem\n  Metric: p95\n"
            "## 2 HYPOTHESES\n- [ ] picks\n  Picks: P1 = cand 1 → `v1`: change; scope: `owned.txt`\n"
            "## 3 TESTS\n- [ ] checks; scope: `out.txt`\n", encoding="utf-8")
        (self.root / "loop" / "ARCHIVE.md").write_text(
            "- NEAR_MISS: v1 — within noise, secondaries ok\n- rejected: old idea\n", encoding="utf-8")
        (self.root / "owned.txt").write_text("own")
        (self.root / "out.txt").write_text("outside the stage-2 scope")
        code, output = self.run_loop("health", "start", "05")
        self.assertEqual(code, 0, output)
        row = json.loads(output)
        self.assertEqual(row["out_of_scope_files"], 1)
        self.assertEqual(row["near_miss_archive"], 1)
        self.assertEqual(row["measure_key_missing"], 0)
        self.assertIn("outside stage-2 scope", self.run_loop("brief")[1])

    def test_kit_names_no_project(self):
        for path in KIT.glob("*"):
            if path.is_file():
                text = path.read_text(encoding="utf-8")
                for word in ("harness", "opencode", "orchestrator", "DeepSeek", "screen.sh", "builder", "units"):
                    self.assertNotIn(word.lower(), text.lower(), f"{path.name}: {word}")


if __name__ == "__main__":
    unittest.main()
