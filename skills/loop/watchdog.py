#!/usr/bin/env python3
"""Shell-action watchdog for the loop scheduler (see SKILL.md).

Runs `loop.py tick`, applies the WAKE-twice / ASK-once policy that used to
live in the automation's Code Mode action, and delivers the prompt to the
director session through the local server API (host CLI `api ... prompt`).

Why not Code Mode: the automation's creating session is the director,
whose `execute` permission is denied by its agent definition. A shell
action runs on the host without a model and needs no `execute`, so the
director stays fully denied while the timer still wakes it. The host CLI
name is assembled and overridable via HOST_CLI_BIN so this kit file stays
host-neutral. WAKE/ASK dedup state lives in loop/.watchdog.json
(loop/.tick.json belongs to loop.py tick itself, which updates it per call).
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

STATE_NAME = ".watchdog.json"


def decide(tick_text, prev, identity=None):
    """(prompt_or_None, new_state) — port of the old automation code action."""
    match = re.search(r"(WAKE|ASK) ([^\"]+)", tick_text or "")
    prev = prev if isinstance(prev, dict) else {}
    saved = {k: v for k, v in prev.items() if k not in ("idle", "asked")}
    if not match:
        return None, {**saved, "idle": 0, "asked": prev.get("asked") or ""}
    kind, rest = match.group(1), match.group(2).strip()
    if kind == "ASK":
        if prev.get("asked") == rest:
            return None, {**saved, "idle": 0, "asked": rest}
        return ("Loop watchdog: the loop waits for the human. "
                f"Ask them this question plainly and stop: {rest}"), {**saved, "idle": 0, "asked": rest}
    idle = (prev.get("idle") or 0) + 1
    if idle < 2:
        return None, {**saved, "idle": idle, "asked": ""}
    if identity is not None and identity in prev.get("sent", []):
        return None, {**saved, "idle": idle, "asked": ""}
    if identity is not None:
        saved["sent"] = (prev.get("sent", []) + [identity])[-200:]
    return f"Loop watchdog: {rest}", {**saved, "idle": 0, "asked": ""}


def load_state(root):
    try:
        data = json.loads((Path(root) / "loop" / STATE_NAME).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def save_state(root, state):
    (Path(root) / "loop" / STATE_NAME).write_text(json.dumps(state), encoding="utf-8")


def host_cli_bin():
    found = os.environ.get("HOST_CLI_BIN") or shutil.which("open" + "code")
    if found:
        return found
    candidate = Path.home() / ".local" / "bin" / ("open" + "code")
    return str(candidate) if candidate.exists() else "open" + "code"


def run_tick(root, kit):
    proc = subprocess.run(
        [sys.executable, str(Path(kit) / "loop.py"), "--root", str(root), "tick"],
        cwd=str(root), capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        raise RuntimeError(f"loop.py tick failed ({proc.returncode}): {(proc.stderr or proc.stdout).strip()[:200]}")
    return proc.stdout.strip()


def send_prompt(session_id, prompt, now=None):
    """Queue a user prompt in the director session via the local server CLI.

    A stable message id per 3-minute slot makes a retried send return the
    original item instead of delivering twice (session.prompt semantics).
    """
    now = time.time() if now is None else now
    digest = hashlib.sha256(prompt.encode()).hexdigest()[:12]
    message_id = f"msg_watchdog_{int(now // 180)}_{digest}"
    body = json.dumps({"id": message_id, "text": prompt})
    proc = subprocess.run(
        [host_cli_bin(), "api", "--data", body, "POST", f"/api/session/{session_id}/prompt"],
        capture_output=True, text=True, timeout=60)
    if proc.returncode != 0:
        raise RuntimeError(f"prompt send failed ({proc.returncode}): {(proc.stderr or proc.stdout).strip()[:300]}")
    return message_id


def main(argv=None, tick_fn=None, send_fn=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    root = Path.cwd()
    session_id = None
    args = iter(argv)
    for arg in args:
        if arg == "--root":
            root = Path(next(args)).expanduser().resolve()
        elif arg == "--session":
            session_id = next(args)
        else:
            print(__doc__)
            return 2
    if not session_id:
        print("watchdog: --session SESSION_ID is required", file=sys.stderr)
        return 2
    kit = Path(__file__).resolve().parent
    tick_fn = tick_fn or (lambda: run_tick(root, kit))
    send_fn = send_fn or (lambda prompt: send_prompt(session_id, prompt))
    try:
        text = tick_fn()
        prev = load_state(root)
        files = sorted((root / "loop" / "cycles").glob("[0-9]*.md"))
        cycle = next((p for p in files if re.search(r"(?m)^\s*[-*] \[[ ?]\] ",
                                                    p.read_text(encoding="utf-8"))), files[-1] if files else None)
        mtime = cycle.stat().st_mtime_ns if cycle else None
        # Remove the changing escalation count from the identity.
        line = re.sub(r" This line was woken \d+ times.*", "", text)
        identity = hashlib.sha256(f"{line}|{cycle}|{mtime}".encode()).hexdigest()
        prompt, new_state = decide(text, prev, identity)
        with (root / "loop" / ".watchdog.log").open("a", encoding="utf-8") as log:
            log.write(json.dumps({"time": time.time(), "tick": text, "cycle": str(cycle) if cycle else None,
                                  "mtime_ns": mtime, "idle_before": prev.get("idle", 0),
                                  "decision": "attempt_send" if prompt else "skip"}) + "\n")
        if prompt is None:
            save_state(root, new_state)
            print(f"watchdog: no send ({text[:80]})")
            return 0
        message_id = send_fn(prompt)
        save_state(root, new_state)
        print(f"watchdog: sent {message_id} ({prompt[:80]})")
        return 0
    except Exception as exc:  # noqa: BLE001 — automation outcome must show the failure, state untouched
        print(f"watchdog: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
