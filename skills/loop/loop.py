#!/usr/bin/env python3
"""Portable improvement-loop driver. Usage: loop.py [--root PROJECT_DIR] init|setup|status|brief|rules|tick|new|stop|go|note TEXT   (see SKILL.md)

tick prints one line for a scheduler:
  QUIET ...  nothing to send
  WAKE ...   send the text to the agent
  ASK ...    send the text to the human (a `[?]` line blocks the current stage)
"""
import json, re, shutil, subprocess, sys, csv, difflib, os, shlex, time, tempfile, fnmatch, hashlib
from datetime import date
from pathlib import Path

KIT = Path(__file__).resolve().parent  # the skill folder: protocol + templates, no project state
SELF = f"python3 {Path(__file__).resolve()}"
if "--root" in sys.argv:               # the project: --root DIR, else the nearest parent of cwd that has loop/PROJECT.md, else cwd
    at = sys.argv.index("--root")
    if at + 1 >= len(sys.argv):
        sys.exit("--root needs a directory")
    ROOT = Path(sys.argv[at + 1]).expanduser().resolve()
    if not ROOT.is_dir():
        sys.exit(f"--root: no such directory {ROOT}")
    del sys.argv[at:at + 2]
    SELF += f" --root {ROOT}"
else:
    ROOT = Path.cwd()
    for parent in ROOT.parents:
        if (parent / "loop" / "PROJECT.md").exists() and not (ROOT / "loop" / "PROJECT.md").exists():
            ROOT = parent
            SELF += f" --root {ROOT}"
            break
LOOP = ROOT / "loop"                   # all project state lives here
REQUIRED = ("goal", "metrics", "measure", "accept", "busy")
CYCLES = LOOP / "cycles"
PROJECT = LOOP / "PROJECT.md"
STATE = LOOP / ".tick.json"
INBOX = LOOP / "INBOX.md"
STALL_TICKS = 6


def goal_sections(text):
    """Capture goal, metric and guards in either supported adapter format."""
    sections = {}
    for key in ("goal", "metric", "guards"):
        match = re.search(r"(?ims)^##\s+" + key + r"s?\s*\n(.*?)(?=^##\s|\Z)", text)
        if match:
            sections[key] = [s.strip() for s in match.group(1).splitlines() if s.strip()]
        else:
            match = re.search(r"(?im)^" + key + r"s?:\s*(.+)$", text)
            sections[key] = [match.group(1).strip()] if match else []
    return sections


def compare_picked_metrics(picked, locked_lines, registry):
    """Compare explicitly mapped metric IDs and constraints; unmapped means unknown."""
    def entries(key, text):
        items = registry.get(key, []) if isinstance(registry, dict) else []
        if not isinstance(items, list):
            return []
        return [x for x in items if isinstance(x, dict) and x.get("text") == text
                and isinstance(x.get("id"), str) and x["id"]]

    locks = entries("locked", "\n".join(locked_lines))
    mismatch = unknown = 0
    for text in picked:
        candidates = entries("picked", text)
        if len(locks) != 1 or len(candidates) != 1:
            unknown += 1
            continue
        lock, candidate = locks[0], candidates[0]
        if candidate["id"] != lock["id"]:
            mismatch += 1
            continue
        mins, values = lock.get("min", {}), candidate.get("min", {})
        equals, actual = lock.get("equals", {}), candidate.get("equals", {})
        if not all(isinstance(x, dict) for x in (mins, values, equals, actual)):
            unknown += 1
            continue
        if any(k not in values or not isinstance(v, (int, float)) or isinstance(v, bool)
               or not isinstance(values[k], (int, float)) or isinstance(values[k], bool)
               for k, v in mins.items()) or any(k not in actual for k in equals):
            unknown += 1
            continue
        mismatch += int(any(values[k] < v for k, v in mins.items())
                        or any(actual[k] != v for k, v in equals.items()))
    return mismatch, unknown


def measurement_key(text):
    """Machine-readable measurement key from PROJECT lines: metric name, command,
    parse key and direction. Missing keys are reported, never invented; a
    `<...>` placeholder counts as missing. Legacy adapters without the new
    keys simply report them missing (brief/status show, tick does not block)."""
    def key(name):
        match = re.search(r"(?im)^" + name + r":\s*(.+?)\s*$", text)
        value = match.group(1).strip() if match else ""
        return "" if not value or value.startswith("<") else value
    name, parse, direction = key("metric_name"), key("measure_parse") or key("measurement_key"), key("direction").lower()
    missing = [k for k, v in (("metric_name", name), ("measure_parse", parse)) if not v]
    invalid = ""
    if direction not in ("minimize", "maximize"):
        if direction:
            invalid = direction
        missing.append("direction")
    return {"metric": name, "cmd": key("measure"), "parse": parse, "direction": direction,
            "missing": missing, "invalid_direction": invalid}


def measurement_key_line(text):
    mk = measurement_key(text)
    if mk["missing"]:
        return "incomplete: missing " + ", ".join(mk["missing"])
    line = f"metric={mk['metric']} parse={mk['parse']} direction={mk['direction']}"
    return line + (f" cmd={mk['cmd'][:160]}" if mk["cmd"] else " cmd=(no measure line)")


def backlog_queue(text):
    """Ordered BACKLOG queue: lines carrying `rank N` and `status: <word>`, by rank.
    Other lines keep their old plain meaning and are ignored here."""
    items = []
    for line in text.splitlines():
        match = re.search(r"rank\s*#?\s*(\d+)\b.*?\bstatus:\s*([A-Za-z]+)", line, re.I)
        if match:
            items.append({"rank": int(match.group(1)), "status": match.group(2).lower(),
                          "text": line.strip().lstrip("-* ").strip()})
    return sorted(items, key=lambda x: (x["rank"], x["text"]))


def parse_scopes(text):
    """Stage-2 edit-scope whitelist: backticked paths after `scope:` on lines in
    the HYPOTHESES section. Placeholder `<...>` tokens are unfilled, not scopes."""
    sections = re.findall(r"(?ims)^##\s*2\s+.*?(?=^##\s|\Z)", text)
    scopes = []
    for line in ("\n".join(sections) if sections else text).splitlines():
        if not re.search(r"\bscope\s*:", line, re.I):
            continue
        tokens = re.findall(r"`([^`\n]+)`", line)
        if not tokens:
            after = re.split(r"\bscope\s*:", line, flags=re.I)[-1]
            tokens = [t.strip() for t in re.split(r"[;,]", after) if t.strip()]
        for token in tokens:
            token = token.strip()
            if token and "<" not in token and token.lower() not in ("scope:", "scope") and token not in scopes:
                scopes.append(token)
    return scopes


def scope_violations(scopes, paths):
    """Paths outside every scope entry; an entry matches itself, files under it,
    or a glob (`*`/`?`) against the whole path."""
    def inside(path):
        for scope in scopes:
            clean = scope.rstrip("/")
            if any(c in clean for c in "*?["):
                if fnmatch.fnmatchcase(path, clean):
                    return True
            elif path == clean or path.startswith(clean + "/"):
                return True
        return False
    return [p for p in paths if not inside(p.removeprefix("./"))]


def near_miss_count(archive_text):
    """ARCHIVE bullet lines tagged NEAR_MISS (kept combinable, not rejections)."""
    return len(re.findall(r"(?im)^\s*[-*]\s+.*\bNEAR_MISS\b", archive_text))


def git_status_entries():
    """-> (ok, [(status, path)]): porcelain entries minus ignored paths."""
    git = subprocess.run(["git", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
                         cwd=ROOT, capture_output=True, env={**os.environ, "GIT_OPTIONAL_LOCKS": "0"})
    if git.returncode != 0:
        return False, []
    raw = git.stdout.decode(errors="replace").split("\0")
    entries = []
    i = 0
    while i < len(raw):
        item = raw[i]
        if len(item) >= 4:
            entries.append((item[:2], item[3:]))
            if "R" in item[:2] or "C" in item[:2]:
                i += 1  # porcelain -z includes a second path for renames/copies
        i += 1
    if entries:
        check = subprocess.run(["git", "check-ignore", "--no-index", "-z", "--stdin"], cwd=ROOT,
                               input=b"\0".join(p.encode() for _, p in entries) + b"\0", capture_output=True)
        ignored = set(check.stdout.decode(errors="replace").split("\0"))
        entries = [(status, path) for status, path in entries if path not in ignored]
    return True, entries


def ownership_paths(text):
    """Explicit others'-files declarations only: an "others' files:" line or section."""
    ownership = []
    for line in text.splitlines():
        if re.search(r"\bothers?['’]?\s+(?:uncommitted\s+)?files?\s*:", line, re.I):
            ownership.extend(re.findall(r"`([^`]+)`", line))
    section = re.search(r"(?ims)^##\s+others?['’]?\s+files\s*\n(.*?)(?=^##\s|\Z)", text)
    if section:
        ownership.extend(re.findall(r"`([^`]+)`", section.group(1)))
    return ownership


def is_other_path(path, ownership):
    return any(path == p.rstrip("/") or path.startswith(p.rstrip("/") + "/") for p in ownership)


def live_scope_violations():
    """Files dirty right now outside the stage-2 scopes of open cycles, or None
    when no open cycle declares a scope (or git/PROJECT is unavailable). Paths
    under loop/ (bookkeeping) and others'-files paths are never violations."""
    if not PROJECT.exists():
        return None
    open_texts = [p.read_text(encoding="utf-8", errors="replace") for p in cycles()
                  if any(k in (" ", "?") for _, items in parse(p) for k, _ in items)]
    scopes = parse_scopes("\n".join(open_texts))
    if not scopes:
        return None
    ok, entries = git_status_entries()
    if not ok:
        return None
    ownership = ownership_paths(PROJECT.read_text(encoding="utf-8", errors="replace"))
    own = [p for _, p in entries if not is_other_path(p, ownership) and not p.removeprefix("./").startswith("loop/")]
    return scope_violations(scopes, own)


def lock_goal():
    path = LOOP / "GOAL.lock"
    sections = goal_sections(PROJECT.read_text(encoding="utf-8"))
    if not all(sections.values()):
        sys.exit("goal lock needs nonempty goal, metric and guards")
    try:
        with path.open("x", encoding="utf-8") as f:
            for key, lines in sections.items():
                f.write(f"## {key.title()}\n" + "\n".join(lines) + "\n\n")
    except FileExistsError:
        sys.exit("loop/GOAL.lock exists; only the human may change it")


def health(phase, cycle_override=None):
    """Read project state without running project commands; append one stable TSV row."""
    if phase not in ("start", "end"):
        sys.exit("health requires start or end")
    if not PROJECT.exists():
        sys.exit("missing loop/PROJECT.md")
    text = PROJECT.read_text(encoding="utf-8")
    files = {PROJECT}
    # Only literal, existing prompt/agent files explicitly named in the adapter.
    for ref in re.findall(r"`([^`\n]+)`", text):
        p = ROOT / ref
        if p.is_file() and p.suffix.lower() in (".md", ".txt") and re.search(r"prompt|agent", ref, re.I):
            files.add(p)
    contents = [p.read_text(encoding="utf-8", errors="replace") for p in sorted(files)]
    lines = [line.strip() for content in contents for line in content.splitlines() if line.strip()]
    normalized = [re.sub(r"\W+", " ", line.lower()).strip() for line in lines]
    duplicates = sum(n - 1 for n in __import__("collections").Counter(normalized).values() if n > 1)
    unique = sorted(set(x for x in normalized if len(x) >= 30))
    near = sum(1 for i, a in enumerate(unique) for b in unique[i + 1:]
               if abs(len(a) - len(b)) <= max(len(a), len(b)) * .15
               and difflib.SequenceMatcher(None, a, b).ratio() >= .9)
    rules = sum(bool(re.match(r"^\s*[-*]\s+(?:\[[ x?-]\]\s*)?", line)) for content in contents for line in content.splitlines())
    stale = set()
    for ref in re.findall(r"`([^`\n]+)`", text):
        if any(c in ref for c in "*{}<>|") or ref.startswith(("pgrep ", "cp ", "git ")):
            continue
        try:
            words = shlex.split(ref)
        except ValueError:
            continue
        for word in words:
            candidate = word.rstrip(".,:;")
            if candidate.startswith(("~/", "./")) or ("/" in candidate and not candidate.startswith(("http", "--"))):
                if re.fullmatch(r"[\w./~-]+", candidate) and not Path(os.path.expanduser(candidate) if candidate.startswith("~/") else ROOT / candidate).exists():
                    stale.add(candidate)
        if words and words[0] not in ("python3", "sh", "node", "cp", "git", "pgrep") and "/" not in words[0] and shutil.which(words[0]) is None and len(words) > 1:
            stale.add(words[0])
    open_items = []
    for name in ("BACKLOG.md", "CHECKLIST.md"):
        p = LOOP / name
        if p.exists():
            for line in p.read_text(encoding="utf-8").splitlines():
                if re.match(r"^\s*[-*]\s+(?!\[[xX?-]\])", line):
                    open_items.append(line)
    ages = []
    for line in open_items:
        for stamp in re.findall(r"\b\d{4}-\d{2}-\d{2}\b", line):
            try:
                ages.append(max(0, (date.today() - date.fromisoformat(stamp)).days))
            except ValueError:
                pass
    git_ok, entries = git_status_entries()
    ownership = ownership_paths(text)
    def other(path):
        return is_other_path(path, ownership)
    dirty = sum(status != "??" and not other(path) for status, path in entries)
    untracked = sum(status == "??" and not other(path) for status, path in entries)
    others_dirty = sum(status != "??" and other(path) for status, path in entries)
    others_untracked = sum(status == "??" and other(path) for status, path in entries)
    open_cycles = []
    for p in cycles():
        if any(k in (" ", "?") for _, items in parse(p) for k, _ in items):
            open_cycles.append(p.read_text(encoding="utf-8"))
    refs = "\n".join(open_cycles)
    orphan_paths, archived_paths = set(), set()
    archive = LOOP / "ARCHIVE.md"
    archive_text = archive.read_text(encoding="utf-8") if archive.exists() else ""
    scopes = parse_scopes(refs)
    own_paths = [p for _, p in entries if not other(p) and not p.removeprefix("./").startswith("loop/")]
    out_of_scope = len(scope_violations(scopes, own_paths)) if scopes else -1  # -1 = no scope declared in an open cycle
    for pattern in re.findall(r"`([^`\n]*<name>[^`\n]*)`", text):
        prefix, suffix = pattern.split("<name>", 1)
        parent = ROOT / prefix.rstrip("/")
        if parent.is_dir():
            for p in parent.iterdir():
                if not p.is_dir() or not (p / suffix.lstrip("/")).exists():
                    continue
                name = re.escape(p.name)
                if re.search(r"(?<![\w-])" + name + r"(?![\w-])", refs):
                    continue
                target = archived_paths if re.search(r"(?<![\w-])" + name + r"(?![\w-])", archive_text) else orphan_paths
                target.add(rel(p))
    cycle, _, _, _ = current()
    if cycle_override is not None:
        if not re.fullmatch(r"\d+", cycle_override):
            sys.exit("health cycle must be numeric")
        cycle = CYCLES / f"{int(cycle_override):02d}.md"
        if not cycle.is_file():
            sys.exit("health cycle does not exist")
    cycle_id = cycle.stem if cycle else "00"
    reports = ROOT / "scratchpad" / "reports"
    blocked = 0
    if reports.is_dir():
        for p in reports.glob("*.md"):
            if re.search(r"(?:cycle[-_]?|c)0*" + re.escape(str(int(cycle_id))) + r"(?:\D|$)", p.name, re.I):
                if re.search(r"\b(?:blocked|conflict|конфликт)\b", p.name + " " + p.read_text(encoding="utf-8", errors="replace"), re.I):
                    blocked += 1
    lock = LOOP / "GOAL.lock"
    current_goal = goal_sections(text)
    locked = goal_sections(lock.read_text(encoding="utf-8")) if lock.exists() else None
    changed = sum(len(list(difflib.ndiff(locked[k], current_goal[k]))) - sum(1 for x in difflib.ndiff(locked[k], current_goal[k]) if x.startswith("  "))
                  for k in current_goal) if locked else -1
    guards = sum(1 for line in locked["guards"] if line not in current_goal["guards"]) if locked else -1
    cycle_text = cycle.read_text(encoding="utf-8") if cycle else ""
    problem = re.search(r"(?ims)^##\s*1\s+PROBLEM\b(.*?)(?=^##\s|\Z)", cycle_text)
    inherited = re.search(r"(?im)^\s*metric\s*:\s*(.+)$", problem.group(1)) if problem else None
    picked = re.findall(r"(?im)^.*\bpicked\b.*\bmetric\s*[:=]\s*(.+)$", cycle_text)
    picks = re.search(r"(?ims)^[ \t]*Picks(?:[ \t]*\([^\n)]*\))?[ \t]*:(.*?)(?=^[ \t]*$|^##\s|\Z)", cycle_text)
    if picks:
        chunks = re.split(r"(?i)\bP\d+\s*=\s*", picks.group(1))[1:]
        for chunk in chunks:
            chunk = re.split(r"(?i)\bNot picked\s*:", chunk)[0]
            explicit = re.search(r"(?i)\bmetric\s*[:=]\s*([^;.\n]+)", chunk)
            picked.append(explicit.group(1).strip() if explicit else inherited.group(1).strip() if inherited else "")
    try:
        registry = json.loads((LOOP / "METRICS.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        registry = {}
    mismatch, unknown = compare_picked_metrics(picked, locked["metric"] if locked else [], registry)
    metrics = {"lines": sum(len(c.splitlines()) for c in contents), "approx_tokens": (sum(len(c) for c in contents) + 3) // 4,
               "rules": rules, "duplicate_lines": duplicates, "near_duplicate_lines": near, "stale_refs": len(stale),
               "open_items": len(open_items), "oldest_days": max(ages) if ages else -1, "dirty_files": dirty if git_ok else -1,
               "untracked_files": untracked if git_ok else -1, "orphan_variants": len(orphan_paths),
               "blocked_reports": blocked, "drift_lines": changed, "guards_changed": guards,
               "picked_metric_mismatch": mismatch, "picked_metric_total": len(picked),
               "others_dirty_files": others_dirty if git_ok else -1,
               "others_untracked_files": others_untracked if git_ok else -1,
               "archived_variants": len(archived_paths), "picked_metric_unknown": unknown,
               "out_of_scope_files": out_of_scope, "near_miss_archive": near_miss_count(archive_text),
               "measure_key_missing": len(measurement_key(text)["missing"])}
    path = LOOP / "HEALTH.tsv"
    row = {"cycle": cycle_id, "phase": phase, **metrics}
    header = None
    if path.exists() and path.stat().st_size:
        with path.open(encoding="utf-8", newline="") as f:
            reader = csv.DictReader(f, delimiter="\t")
            header = reader.fieldnames
            if any(r.get("cycle", "").isdigit() and int(r["cycle"]) == int(cycle_id) for r in reader):
                sys.exit(f"health snapshot already exists for cycle {cycle_id}")
    with path.open("a", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=header or list(row), extrasaction="ignore", delimiter="\t", lineterminator="\n")
        if f.tell() == 0:
            writer.writeheader()
        writer.writerow(row)
    return {**row, "archived_removable_candidates": sorted(archived_paths),
            "unreferenced_variants": sorted(orphan_paths)}


def health_rows():
    path = LOOP / "HEALTH.tsv"
    if not path.exists():
        return []
    with path.open(encoding="utf-8", newline="") as f:
        return list(csv.DictReader(f, delimiter="\t"))


def health_delta_values(rows):
    if not rows:
        return {}
    last = rows[-1]
    previous = next((r for r in reversed(rows[:-1]) if r.get("cycle") != last.get("cycle")), None)
    if previous is None:
        return {}
    fields = [k for k in last if k not in ("cycle", "phase") and k in previous
              and re.fullmatch(r"-?\d+", last[k] or "") and re.fullmatch(r"-?\d+", previous[k] or "")]
    return {k: int(last[k]) - int(previous[k]) for k in fields}


def health_delta():
    rows = health_rows()
    if not rows:
        return "health: no data"
    delta = health_delta_values(rows)
    if not delta:
        return f"health: cycle {rows[-1]['cycle']}; no prior cycle"
    # brief is read by the strong model every time: only moved counters (guards_changed always — it is a guard)
    shown = {k: v for k, v in delta.items() if v or k == "guards_changed"}
    hidden = len(delta) - len(shown)
    return "health Δ " + " ".join(f"{k}={v:+d}" for k, v in shown.items()) + (f" (+{hidden} unchanged)" if hidden else "")


def rel(path):
    return path.relative_to(ROOT).as_posix()


def commit_own(paths, message):
    """Commit files the driver itself wrote, by explicit path, so no worker meets
    them as someone's uncommitted work. Not a git work tree → nothing to do."""
    paths = [rel(p) for p in paths if p.exists()]
    inside = subprocess.run(["git", "rev-parse", "--is-inside-work-tree"], cwd=ROOT, capture_output=True, text=True)
    if not paths or inside.returncode or inside.stdout.strip() != "true":
        return None
    paths = [p for p in paths if subprocess.run(["git", "check-ignore", "-q", "--", p], cwd=ROOT).returncode]
    if not paths:
        return None
    subprocess.run(["git", "add", "--", *paths], cwd=ROOT, capture_output=True)
    done = subprocess.run(["git", "commit", "-q", "-m", message, "--only", "--", *paths],
                          cwd=ROOT, capture_output=True, text=True)
    if done.returncode:
        if "nothing to commit" not in (done.stdout + done.stderr) and "no changes added" not in (done.stdout + done.stderr):
            subprocess.run(["git", "reset", "-q", "--", *paths], cwd=ROOT, capture_output=True)
            print(f"loop: could not commit {' '.join(paths)}: {(done.stderr or done.stdout).strip()[:200]}", file=sys.stderr)
        return None
    return subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=ROOT, capture_output=True, text=True).stdout.strip()


def cycles():
    files = [p for p in CYCLES.glob("*.md") if re.fullmatch(r"\d+", p.stem)]
    return sorted(files, key=lambda p: int(p.stem))


def retro_result(path):
    """(result kind, artifact_ok) from a retro RESULT line; (None, False) when absent.

    Hard-rules #5: the RESULT line's kind is the gate for `new`; a shipped kind
    with a missing/malformed artifact is a `brief` warning, not a block —
    a typo in retro prose must not close the next cycle forever.
    `stopped early` and `rejected` shipped nothing and need no artifact.
    """
    text = path.read_text(encoding="utf-8")
    retro = re.search(r"(?ims)^##\s*7\s+RETRO\b[^\n]*\n(.*?)(?=^##\s|\Z)", text)
    if not retro:
        return None, False
    match = re.search(r"(?im)^\s*RESULT:\s*(accepted change|minimum result|removed blocker|stopped early|rejected)\b([^\n]*)$", retro.group(1))
    if not match:
        return None, False
    kind = match.group(1).lower()
    if kind in ("stopped early", "rejected"):
        return kind, True
    tail = re.fullmatch(r"(?:\s+[^\n—]*?)?\s+—\s+([^\s]+)\s*", match.group(2))
    if not tail:
        return kind, False
    artifact = tail.group(1).strip("`")
    if (ROOT / artifact).exists():
        return kind, True
    if re.fullmatch(r"[0-9a-fA-F]{7,40}", artifact):
        check = subprocess.run(["git", "cat-file", "-e", artifact + "^{commit}"],
                               cwd=ROOT, capture_output=True)
        if check.returncode == 0:
            return kind, True
    return kind, False


def cycle_result(path):
    """Return a completed retro's result kind (artifact shape is retro_result's second value)."""
    return retro_result(path)[0]


def new_cycle():
    CYCLES.mkdir(parents=True, exist_ok=True)
    last = cycles()
    if last and int(last[-1].stem) != 0 and not cycle_result(last[-1]):
        sys.exit(f"cycle {last[-1].stem} needs a RETRO RESULT with an existing commit or path")
    n = int(last[-1].stem) + 1 if last else 1
    path = CYCLES / f"{n:02d}.md"
    if path.exists():
        sys.exit(f"{rel(path)} already exists")
    template = (KIT / "cycle.template.md").read_text(encoding="utf-8").replace("{N}", str(n))
    path.write_text(template, encoding="utf-8")
    try:
        snapshot = health("start", str(n))
    except BaseException:
        path.unlink()
        raise
    rows = health_rows()
    delta = health_delta_values(rows)
    drift = any(delta.get(k, snapshot[k] if len(rows) == 1 else 0) > 0
                for k in ("drift_lines", "guards_changed"))
    if n % 3 and not drift:
        template = re.sub(r"(?ms)^## 0 HYGIENE\n.*?(?=^## 1 PROBLEM)", "", template)
        path.write_text(template, encoding="utf-8")
    return path


def parse(path):
    """-> [(stage title, [(mark, text)])]. Checkbox lines count at any indent; a stage = heading of level 2+."""
    stages = []
    for line in path.read_text(encoding="utf-8").splitlines():
        head = re.match(r"^#{2,}\s+(.*)", line)
        mark = re.match(r"^\s*[-*] \[(.)\] (.*)", line)
        if head:
            stages.append((head.group(1).strip(), []))
        elif mark:
            if not stages:
                sys.exit(f"{rel(path)}: checkbox line before any `## stage` heading: {line.strip()[:60]}")
            stages[-1][1].append((mark.group(1), mark.group(2)))
    if not any(items for _, items in stages):
        sys.exit(f"{rel(path)}: no stage with checkbox lines (truncated?). Restore it or delete the file.")
    return stages


def current():
    """-> (cycle path, stage title, open lines, question lines) of the first unfinished stage; stage None = closed."""
    files = cycles()
    if not files:
        return None, None, [], []
    for path in files:  # the earliest unfinished cycle wins: a re-opened setup (00) goes before later cycles
        for title, items in parse(path):
            todo = [t for k, t in items if k == " "]
            ask = [t for k, t in items if k == "?"]
            if todo or ask:
                return path, title, todo, ask
    return files[-1], None, [], []


def write_status():
    """Render recorded facts, without inferring measurement state or verdicts."""
    files = cycles()
    if not files:
        return
    path, active, _, _ = current()
    text = path.read_text(encoding="utf-8")
    sections = {}
    for match in re.finditer(r"(?ms)^##\s+(\d+)\s+([^\n]+)\n(.*?)(?=^##\s|\Z)", text):
        sections[int(match.group(1))] = match.group(3)
    names = {0: "Подготовка", 1: "Проблема", 2: "Гипотезы", 3: "Проверки",
             4: "Замеры", 5: "Решение", 6: "Выкатка", 7: "Итоги"}
    lines = [f"# Цикл {int(path.stem)}", "", "## Этапы", ""]
    for title, items in parse(path):
        number = re.match(r"(\d+)", title)
        if not number:
            continue
        n = int(number.group(1))
        mark = "▶" if title == active else "✓" if items and all(k not in (" ", "?") for k, _ in items) else "○"
        lines.append(f"- {mark} {n} — {names.get(n, title)}")
    def excerpt(heading, values):
        lines.extend(["", f"## {heading}", ""])
        lines.extend(f"- {value.strip()[:500]}" for value in values if value.strip())
        if lines[-1] == "":
            lines.append("Пока нет записей.")
    picks = re.findall(r"(?im)^\s*(?:Director's picks, verbatim:|Picks:)\s*(.+)$", sections.get(2, ""))
    excerpt("Выбранные гипотезы", picks)
    runs = re.findall(r"(?im)^\s*[-*]?\s*((?:Started|Finished|Stopped|Заверш[её]н|Запущен)[^\n]*)", sections.get(4, ""))
    for status in sorted((ROOT / "results").glob("**/.measure.status.json")):
        try:
            data = json.loads(status.read_text(encoding="utf-8"))
            pid = data.get("pid")
            if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
                continue
            try:
                os.kill(pid, 0)
            except PermissionError:
                pass
            runs.append(f"Работает: {str(data.get('what', 'замер'))[:120]} — {data.get('done', '?')}/{data.get('total', '?')}")
        except (OSError, ValueError, AttributeError, TypeError):
            continue
    excerpt("Замеры: записи цикла", runs[-5:])
    verdicts = re.findall(r"(?im)^\s*([a-z0-9][\w.-]*\s+—\s+(?:ACCEPTED|REJECTED|NOT MEASURED)[^\n]*)", sections.get(5, ""))
    excerpt("Вердикты", verdicts)
    if PROJECT.exists():
        excerpt("Ключ измерения", [measurement_key_line(PROJECT.read_text(encoding="utf-8", errors="replace"))])
    backlog = LOOP / "BACKLOG.md"
    if backlog.exists():
        queue = backlog_queue(backlog.read_text(encoding="utf-8", errors="replace"))
        nxt = next((i for i in queue if i["status"] == "queued"), None)
        if nxt:
            excerpt("Очередь бэклога", [f"#{nxt['rank']} {nxt['text']}"[:500]])
    rollout = [line.strip() for line in sections.get(6, "").splitlines()
               if re.search(r"\b[0-9a-f]{7,40}\b", line)]
    excerpt("Выкатка: записи цикла", rollout)
    results = []
    for prev in files[-3:]:
        retro = re.search(r"(?ms)^##\s*7\s+RETRO\b[^\n]*\n(.*?)(?=^##\s|\Z)",
                          prev.read_text(encoding="utf-8"))
        if retro:
            for result in re.findall(r"(?m)^RESULT:\s*(.+)$", retro.group(1)):
                if "<" not in result and ">" not in result:
                    results.append(f"Цикл {int(prev.stem)}: {result}")
    excerpt("Последние три цикла", results)
    output = "\n".join(lines) + "\n"
    target = LOOP / "STATUS.md"
    if target.exists() and target.read_text(encoding="utf-8") == output:
        return
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=LOOP, delete=False) as tmp:
        try:
            tmp.write(output)
            tmp.close()
            os.replace(tmp.name, target)
        finally:
            if os.path.exists(tmp.name):
                os.unlink(tmp.name)


def placeholders():
    """Adapter keys unfilled, blank or deleted; None = no adapter file."""
    if not PROJECT.exists():
        return None
    text = PROJECT.read_text(encoding="utf-8")
    bad = re.findall(r"^(\w+):\s*(?:<[^>\n]*>)?\s*$", text, re.M)
    have = set(re.findall(r"^(\w+):", text, re.M))
    return bad + [key for key in REQUIRED if key not in have]


def busy():
    """-> (count, error). Unknown state is an error, never 'idle': a false idle starts a second run."""
    m = re.search(r"^busy:\s*(.+)$", PROJECT.read_text(encoding="utf-8"), re.M) if PROJECT.exists() else None
    if not m or not m.group(1).strip() or m.group(1).strip().startswith("<"):
        files = cycles()
        if files and int(files[-1].stem) > 0:
            return None, "no `busy` line"  # after setup a missing command is an error, not idle
        return 0, None  # not configured yet (setup cycle)
    try:
        proc = subprocess.run(m.group(1), shell=True, cwd=ROOT, capture_output=True, text=True, timeout=30)
    except Exception as exc:  # noqa: BLE001
        return None, f"{type(exc).__name__}"
    out = proc.stdout.strip()
    if not re.fullmatch(r"\d+", out):
        return None, f"expected one number, got {out[:40]!r} (exit {proc.returncode})"
    workers = 0
    for path in (LOOP / ".workers").glob("*.json"):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            updated, count = data.get("updated"), data.get("count")
            if (isinstance(updated, (int, float)) and 0 <= time.time() - updated <= 90
                    and isinstance(count, int) and not isinstance(count, bool) and count > 0
                    and _pid_alive(data.get("pid"))):
                workers += count
        except (OSError, ValueError, TypeError, AttributeError):
            continue
    return int(out) + workers + sum(_pid_alive(data.get("pid")) for _, data, _ in _bg_statuses()), None


def inbox():
    """Unprocessed remarks from the human (or whoever steers): lines of loop/INBOX.md that are not headings or done items."""
    if not INBOX.exists():
        return []
    lines = [l.strip() for l in INBOX.read_text(encoding="utf-8").splitlines()]
    return [l for l in lines if l and not l.startswith("#") and not re.match(r"^[-*] \[[x-]\]", l)]


def _state():
    try:
        data = json.loads(STATE.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return {}
    return data if isinstance(data, dict) else {}


def _save_state(state):
    try:
        STATE.write_text(json.dumps(state), encoding="utf-8")
    except OSError:
        pass


def _pid_alive(pid):
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return False
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except (OSError, OverflowError, ValueError):
        return False
    return True


def _bg_statuses():
    """Status files from background holders: results/** plus any `busy:` path."""
    paths = set()
    results = ROOT / "results"
    if results.is_dir():
        paths.update(results.rglob(".measure.status.json"))
    try:
        line = re.search(r"^busy:\s*(.+)$", PROJECT.read_text(encoding="utf-8"), re.M)
    except OSError:
        line = None
    if line:
        for token in line.group(1).split():
            clean = token.strip("\"'`,;")
            if clean.endswith(".measure.status.json"):
                paths.add(Path(clean) if os.path.isabs(clean) else ROOT / clean)
    out = []
    for path in paths:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            done_stamp = data.get("updated") or data.get("started") or path.stat().st_mtime
        except Exception:  # noqa: BLE001
            continue
        if isinstance(data, dict) and isinstance(data.get("what"), str) and data["what"]:
            out.append((path, data, float(done_stamp) if isinstance(done_stamp, (int, float)) else 0.0))
    return out


def _bg_finished():
    """WAKE text if a seen-live background run finished since the last tick."""
    state = _state()
    live = state.get("bg_live") if isinstance(state.get("bg_live"), dict) else {}
    reported = state.get("bg_reported") if isinstance(state.get("bg_reported"), list) else []
    last_tick = state.get("bg_last_tick") if isinstance(state.get("bg_last_tick"), (int, float)) else None
    now = time.time()
    finished = None
    keep = {}
    for _path, data, stamp in _bg_statuses():
        key = f"{data.get('what')}|{data.get('pid')}|{data.get('started')}"
        if _pid_alive(data.get("pid")):
            keep[key] = data.get("done", 0)
        elif key not in reported and (key in live or (last_tick is not None and stamp > last_tick)):
            if finished is None:
                finished = data
            reported.append(key)
            live.pop(key, None)
        else:
            live.pop(key, None)
    state.update({"bg_live": keep, "bg_reported": reported[-50:], "bg_last_tick": now})
    _save_state(state)
    if finished is not None:
        rows = finished.get("done") if isinstance(finished.get("done"), int) else 0
        return f"Loop watchdog: {finished['what']} finished, rows {rows}"
    return None


def stalled(key):
    """Counts consecutive WAKEs for the same line."""
    state = _state()
    count = state.get("count", 0) + 1 if state.get("key") == key else 1
    state.update({"key": key, "count": count})
    _save_state(state)
    return count


def tick():
    if (LOOP / "STOP").exists():
        return "QUIET stopped by loop/STOP"
    finished = _bg_finished()
    if finished:
        return f"WAKE {finished}"
    path, stage, todo, ask = current()
    if path is None:
        return f"WAKE no cycle yet: run `{SELF} init`."
    setup = int(path.stem) == 0
    missing = placeholders()
    if not setup and (missing is None or missing):
        return (f"WAKE {rel(PROJECT)} is {'missing' if missing is None else 'unfilled: ' + ', '.join(dict.fromkeys(missing))}. "
                f"Fill it (see {KIT}/setup.template.md) before cycle work.")
    notes = inbox()
    if notes:  # the human's word goes before any line, even while a measurement runs
        return (f"WAKE {len(notes)} remark(s) in {rel(INBOX)} wait: read them first, act on each (change the cycle file, "
                f"stop or redo work as told), mark each `- [x]` with what you did. First: {notes[0][:160]}")
    running, error = busy()
    if error:
        return f"WAKE the `busy` command in {rel(PROJECT)} is broken ({error}); it must print one number. Fix it before anything else; do not start a measurement."
    if running:
        return "QUIET"
    if ask:
        return "ASK " + " | ".join(ask) + (f"  (blocked until answered: {todo[0]})" if todo else "")
    if stage is None:
        return f"WAKE cycle {path.stem} is closed: run `{SELF} new`, then do stage 1 ({KIT}/SKILL.md)."
    # Later recorded work supersedes an earlier, forgotten unchecked template.
    sections = re.split(r"(?m)^##\s+", path.read_text(encoding="utf-8"))
    active_number = re.match(r"(\d+)\b", stage)
    if active_number and not setup:
        later = []
        for section in sections[1:]:
            heading, _, body = section.partition("\n")
            number = re.match(r"(\d+)\b", heading)
            if not number or int(number.group(1)) <= int(active_number.group(1)):
                continue
            if re.search(r"(?m)^\s*[-*] \[[xX-]\] ", body) or re.search(
                    r"(?im)^\s*(?:[-*] \[ \] )?(?:started|finished|stopped|start blocked|.*\bsmoke\b)[,: ]", body):
                later.append(heading.strip())
        if later:
            return (f"WAKE cycle {path.stem}: later-stage work recorded in stage {later[-1]}; "
                    f"reconcile earlier stage {stage} in {rel(path)} before continuing.")
    count = stalled(f"{path.name}|{stage}|{todo[0]}")
    text = (f"WAKE nothing is running. Cycle {path.stem}, stage {stage}, next line: {todo[0]} "
            f"Load skill `loop` ({KIT}/SKILL.md), read {rel(PROJECT)} and {rel(path)}; do that line, mark it, keep going; "
            "end the turn only with work running in the background.")
    if count >= STALL_TICKS:
        text += (f" This line was woken {count} times without change: if it cannot be done, mark it `[-]` with the reason "
                 "or `[?]` with the exact question for the human.")
    return text


RULES_SEEN_TTL = 3600  # seconds: director rules are reprinted at most hourly unless director.md changes


def director_rules(force=False):
    """Full director rules on the first `brief` of the hour or after director.md changes; otherwise
    one line. Every brief used to reprint ~2.5 KB into the strong model's context (c35 review)."""
    text = (KIT / "director.md").read_text(encoding="utf-8")
    sha = hashlib.sha256(text.encode("utf-8")).hexdigest()[:12]
    seen = LOOP / ".brief-rules"
    now = int(time.time())
    try:
        old_sha, old_at = seen.read_text(encoding="utf-8").split()
        if not force and old_sha == sha and now - int(old_at) < RULES_SEEN_TTL:
            return (f"director rules unchanged (sha {sha}), shown <{RULES_SEEN_TTL // 60} min ago; "
                    "reprinted on change or hourly; `brief` with text `full` reprints now")
    except (OSError, ValueError):
        pass
    try:
        LOOP.mkdir(parents=True, exist_ok=True)
        seen.write_text(f"{sha} {now}\n", encoding="utf-8")
    except OSError:
        pass
    return text


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "status"
    if cmd == "init":
        LOOP.mkdir(parents=True, exist_ok=True)
        if not PROJECT.exists():
            shutil.copy(KIT / "PROJECT.template.md", PROJECT)
        for name in ("BACKLOG.md", "ARCHIVE.md", "INBOX.md"):
            if not (LOOP / name).exists():
                hint = "# Ordered queue, one line per item: rank N, then status queued|picked|done|dropped, then the item.\n" if name == "BACKLOG.md" else ""
                (LOOP / name).write_text(f"# {name[:-3].title()}\n{hint}", encoding="utf-8")
        if not cycles():
            CYCLES.mkdir(parents=True, exist_ok=True)
            shutil.copy(KIT / "setup.template.md", CYCLES / "00.md")
        print(rel(cycles()[-1]))
    elif cmd == "setup":
        path = CYCLES / "00.md"
        CYCLES.mkdir(parents=True, exist_ok=True)
        if path.exists():  # goal changed: the old setup is kept beside, a fresh one is opened
            n = len(list(CYCLES.glob("setup-old-*.md"))) + 1
            path.rename(CYCLES / f"setup-old-{n}.md")
        shutil.copy(KIT / "setup.template.md", path)
        print(rel(path))
    elif cmd == "lock":
        lock_goal()
        print(rel(LOOP / "GOAL.lock"))
    elif cmd == "health":
        args = sys.argv[2:]
        if len(args) not in (1, 2):
            sys.exit("health requires start|end [cycle]")
        print(json.dumps(health(args[0], args[1] if len(args) == 2 else None), sort_keys=True))
    elif cmd == "new":
        path, stage, _, _ = current()
        if path and stage:
            sys.exit(f"cycle {path.stem} still open at stage {stage}")
        path = new_cycle()
        commit_own([path, LOOP / "HEALTH.tsv"], f"Open loop cycle {int(path.stem)}")
        print(rel(path))
        print(f"Cycle {int(path.stem)} opened — dispatch its first line NOW (brief), do not end the turn")
    elif cmd == "rules":
        print((KIT / "SKILL.md").read_text(encoding="utf-8").split("---", 2)[-1].strip())
    elif cmd in ("stop", "go"):
        LOOP.mkdir(parents=True, exist_ok=True)
        if cmd == "stop":
            (LOOP / "STOP").write_text(" ".join(sys.argv[2:]) + "\n", encoding="utf-8")
        elif (LOOP / "STOP").exists():
            (LOOP / "STOP").unlink()
        print("loop paused: loop/STOP present" if cmd == "stop" else "loop running: loop/STOP removed")
    elif cmd == "note":
        words = " ".join(sys.argv[2:]).strip()
        if not words:
            sys.exit("note needs text")
        LOOP.mkdir(parents=True, exist_ok=True)
        with INBOX.open("a", encoding="utf-8") as handle:
            handle.write(("" if INBOX.exists() and INBOX.stat().st_size else "# Inbox\n") + words.replace("\n", " ") + "\n")
        commit_own([INBOX], "Loop inbox: human remark")
        print(f"noted in {rel(INBOX)}")
    elif cmd in ("status", "brief"):
        if cmd == "brief":
            print(director_rules(force="full" in sys.argv[2:]))
            print(health_delta())
            recent = [p for p in cycles() if int(p.stem) != 0][-2:]
            if len(recent) == 2 and all(cycle_result(p) in ("removed blocker", "rejected") for p in recent):
                print("ESCALATE to human: two consecutive cycles without an accepted change; explain the cause.")
            all_cycles = cycles()
            if all_cycles and int(all_cycles[-1].stem) != 0:
                kind, artifact_ok = retro_result(all_cycles[-1])
                if kind and not artifact_ok:
                    print(f"retro artifact warning: cycle {all_cycles[-1].stem} RESULT ({kind}) shipped but its "
                          "artifact is missing/malformed (one — + existing path/commit as last token); "
                          "fix the retro line — `new` is not blocked by this.")
        if (LOOP / "STOP").exists():
            print("PAUSED by loop/STOP (`go` removes it)")
        path, stage, todo, ask = current()
        running, error = busy()
        if path is None:
            print(f"no cycle yet: run `{SELF} init`")
            return
        print(f"cycle {path.stem} | stage {stage or 'closed'} | running {error or running}")
        if PROJECT.exists():
            print("  measure-key:", measurement_key_line(PROJECT.read_text(encoding="utf-8", errors="replace")))
        backlog = LOOP / "BACKLOG.md"
        if backlog.exists():
            queue = backlog_queue(backlog.read_text(encoding="utf-8", errors="replace"))
            nxt = next((i for i in queue if i["status"] == "queued"), None)
            if nxt:
                print(f"  backlog next: #{nxt['rank']} {nxt['text'][:160]}")
            elif queue:
                print(f"  backlog queue: {len(queue)} entries, none queued")
        violations = live_scope_violations()
        if violations is not None:
            if violations:
                names = f": {', '.join(violations[:3])}" if len(violations) <= 10 else " (list: git status)"
                print(f"  scope: {len(violations)} file(s) outside stage-2 scope{names}")
            else:
                print("  scope: clean (no dirty file outside stage-2 scope)")
        for t in inbox():
            print("  [inbox]", t[:160])
        for t in ask:
            print("  [?]", t)
        for t in todo:
            print("  [ ]", t)
        missing = placeholders()
        if missing is None or missing:
            print(f"  {rel(PROJECT)}: " + ("missing" if missing is None else "unfilled " + ", ".join(missing)))
    elif cmd == "tick":
        print(tick())
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    try:
        try:
            main()
        finally:
            write_status()
    except OSError as exc:
        sys.exit(f"loop: cannot write project state under {LOOP}: {exc}")
