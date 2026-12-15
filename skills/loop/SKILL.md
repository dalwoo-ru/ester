---
name: loop
description: Autonomous improvement loop (луп / цикл улучшений) for any goal in any project — set goal + metric once, then endless 7-stage cycles (problem → hypotheses → tests → run → select → rollout → retro) with holdout, guards and a judge separate from the proposer. Load when the user says loop / луп / «запусти луп» / «улучшай, пока не станет хорошо» / "improve X until it's good" / "keep iterating on this", or the project has loop/PROJECT.md.
---

# Improvement loop

A method, not a project. It improves whatever the project's goal says: a product metric, a prompt, a model pipeline, a
doc set, build time, anything measurable. The loop knows no goal of its own; do not assume one from other repos.

## Start here (do not rediscover)

`<skill>` = the folder of this file. From the project root:

1. `python3 <skill>/loop.py status` — prints cycle, stage, open lines. That is the whole state; do not re-derive it from
   code, history or other projects, and do not re-verify closed lines.
2. It says `no cycle yet` → `python3 <skill>/loop.py init`. It creates `loop/` in the project and opens cycle 0 (setup).
3. Do the first open line of the current stage, write its result under it, mark it, go on.
4. Read `loop/PROJECT.md` for how to measure, accept, roll out; `loop/ARCHIVE.md` before proposing a hypothesis.

## Files

| File | Scope | Holds |
|---|---|---|
| this skill folder | universal | this protocol, `loop.py`, templates; never copied into the project |
| `loop/PROJECT.md` | project | goal, metrics, guards, how to measure / roll out / roll back, limits, `busy` command, machine-readable measurement key (`metric_name`, `measure`, `measure_parse`, `direction`) |
| `loop/cycles/NN.md` | one cycle | the seven stages of that cycle with their own entities |
| `loop/BACKLOG.md` | project | ordered queue for later cycles — one line per item with `rank N` and `status:` (queued\|picked\|done\|dropped); fed by stages 2 and 7 |
| `loop/ARCHIVE.md` | project | every rejected hypothesis, every NEAR_MISS and removed test, one line each + why |
| `loop/INBOX.md` | project | remarks from the human, processed before anything else |
| `loop/PROPOSALS.md` | project | queue of "rule X should be removed/changed" findings (id, date, cycle, text, evidence, helps-work vs restricts-without-a-right test); batch-voted at >=5 open or the weekly Monday 00:00 GMT deadline — see stage 7 |
| `loop/STOP` | project | present = loop paused |
| `loop/GOAL.lock` | human-owned | initial goal, metric and guards; never rewritten by the loop |
| `loop/HEALTH.tsv` | project | append-only automatic snapshots, one per new cycle |

## Cycle 0 = setup, once per project

The skill carries no goal and no metric. `init` opens `loop/cycles/00.md`: goal (one sentence from the human — the only
required human input), metric + guards, a measuring command, a baseline with its spread and base-vs-base noise floor, a known-worse variant that
the metric must catch, the accept rule, and the machine-readable measurement key (`metric_name`, the `measure` command, `measure_parse` — a JSON key/path or `judged` — and `direction`). Its output is a filled `loop/PROJECT.md`. Goal or metric changed later (even mid-cycle) → mark the open lines of the current cycle `[-] goal changed`, run
`loop.py setup`: the old setup is kept as `setup-old-N.md`, a fresh cycle 0 opens and goes first.

## A cycle = optional hygiene and seven stages, always in this order

0. **HYGIENE** — on every third cycle, or if the latest snapshot delta has positive `drift_lines` or `guards_changed`: check rules, backlog and workspace as specified in the cycle template; goal/guard drift → human. Otherwise start at PROBLEM. `new` automatically records one health snapshot; `brief` compares it with the previous cycle's snapshot.

Each stage has an exit artifact. A stage is closed when all its checkbox lines are `[x]` or `[-]`.

1. **PROBLEM** — exactly one problem. Line: metric, value now, target, guards (what must not get worse), why this one
   now. Taken from BACKLOG (lowest `rank` whose `status: queued` first; mark that line `picked` when used), the previous cycle's stage 7, or the human's remarks. "Value now" is measured in this cycle,
   not assumed: measure base-vs-base noise once per measurement window or model change (including setup), recording the standard error (SE) of the paired base-vs-base effect and its conditions; reuse it within that window/model. If missing, measure it before selection. If the measurement shows there is no problem, write that, drop the remaining stages with `[-]`, go to 7.
   Specify a minimum result: the smallest deliverable this cycle ships for sure, with artifact and verification, sized to fit.
2. **HYPOTHESES** — at least 5 candidate changes for that problem, each = one change + the mechanism it relies on +
   expected effect on the metric + cost of testing + risk. Check ARCHIVE first: no repeats without a new reason. For each
   picked one name the cheapest observation that would kill its mechanism, and make it before building anything.
   Each picked hypothesis also lists its edit scope — the backticked files/dirs it may touch, written after `scope:` on
   its picks line (e.g. scope colon, then backticked `src/api/` and `src/db/pool.ts`): a variant edits nothing outside its scope; growing the
   scope means amending that line first, with the reason. Leftover candidates enter the BACKLOG queue with rank and
   status. ARCHIVE `NEAR_MISS:` entries are the one repeat allowed without new reason: two or more may be combined into
   a single picked hypothesis (stated as combined), re-gated as one variant in stages 3–5 on fresh measurement.
3. **TESTS** — per picked hypothesis: which existing check measures it. If no existing check can tell better from worse,
   write a new one with a paired control. Before variant runs, precommit the numeric accept rule, effect direction, secondary metrics and their no-worsening criteria, holdout and guards.
   CASCADE primary screening: start with a small cheap sample (e.g. 5–10 calls per candidate), drop clear losers early,
   and grow sample size or precision only for survivors and only as far as needed to separate them (successive halving
   or a sequential test). Never run full-size samples (e.g. 145 calls) across candidates before selection; inconclusive
   is not a loss. Preserve precommitted guards, untouched holdout, and the full gate required for final acceptance.
   The primary value is extracted by PROJECT's measurement key (`metric_name` / `measure_parse` / `direction`; `measure_parse: judged` means a judge score, no JSON key) — precommitted there, never re-picked after seeing results. Use the measured base-vs-base noise floor: a favorable primary effect > 2 × SE is accepted by number if holdout and all guards hold; an effect within ±2 × SE may go to director judgement only when `judgement: allowed` (default). An unfavorable effect beyond 2 × SE is rejected. Missing or invalid noise/metrics is an error, not a tie. Record estimated wall time;
   checks must finish within the cycle. If too long, shrink the problem or check; never skip it.
4. **RUN** — baseline and variants under the same conditions (same time window, same load); variant = base + one change.
   Raw results stored where PROJECT.md says.
5. **SELECT** — apply the accept rule written in stage 3, never one adjusted after seeing results. Per hypothesis: accepted / rejected / inconclusive (one paired
   re-run, then decide). One line of evidence each. An unfinished run or missing verification is not rejection: resolve the
   blocker in-cycle by finishing, shrinking the sample, or using an independent reviewer now. Within noise, the director may accept by judgement only if holdout and every guard hold and no precommitted secondary metric worsens; consider variance, wall time, quality, simplicity and rollout cost where applicable. Write `JUDGEMENT: <reasons per metric>` with the decision and evidence for each secondary metric. If forbidden, reject the tie; a failed guard always rejects, never judgement. The director must not judge its own proposed change: use an independent judge or human.
   One exception to reject-the-tie: a variant within ±2 × SE whose holdout and guards hold and whose every precommitted secondary metric is non-negative, but which is not accepted, is a **NEAR_MISS**, not a rejection — tag its evidence line `NEAR_MISS:` and keep the variant (path recorded) for stage 7.
6. **ROLLOUT** — accepted changes into the base and the live target per PROJECT.md: backup, apply, verify live, record
   the rollback command. "Nothing accepted" is allowed only with a shipped blocker fix enabling acceptance next cycle.
   Before rollout, the live scope check in `brief`/`status` must show no dirty file outside the stage-2 scope (the same
   count is recorded as health `out_of_scope_files` when a snapshot is taken mid-cycle; `-1` there = no scope declared
   in an open cycle); a diff outside scope is amended into the stage-2 line with a reason or reverted — never silently.
7. **RETRO** — rejected → ARCHIVE; NEAR_MISS → ARCHIVE as one `NEAR_MISS:` line (effect, SE, secondary results, variant
   path), kept combinable in a later cycle and re-gated there as one combined variant — a NEAR_MISS alone never satisfies
   the RESULT line below; tests that never discriminated → remove with a line of what they checked; new problem
   candidates → BACKLOG queue (rank, status); fix PROJECT.md (and tell the human if this skill's rule is wrong) if the cycle showed a rule is wrong.
   Proposal-queue step: count open rows in `loop/PROPOSALS.md` (any "rule X should be removed/changed" finding from this cycle goes there first, with evidence + the helps-work vs restricts-without-protecting-a-right test). If open >=5, or the oldest open proposal is older than 7 days (rolling age; an empty queue is a no-op), the director files ALL open proposals as ONE batch vote of the 3 parts via the charter procedure (live transport, clean calls, parallel, Attention reasoning ON, abstention allowed, re-ask once) and records results per item; votes are advisory (director + human decide deployment). Items touching the L1 frame/rights/switch-off/charter text are rejected from the queue — charter items go via the ordinary charter procedure.
   First line exactly: `RESULT: <accepted change [name] | minimum result | removed blocker> — <existing-token>` for a kind that shipped something, or `RESULT: <stopped early | rejected> — <free text>` when nothing shipped. Validator (`loop.py cycle_result`): the hard gate is a RESULT line with a known kind. For shipped kinds the text after the kind SHOULD match one `—` separator plus a single-token artifact as the LAST token (no trailing prose or punctuation, no second `—` in the prose before it — use `;` or `:`; the token must be a path that exists in the project or a 7–40 hex commit that already exists at `new` time); a missing/malformed artifact is a `brief` warning ("retro artifact warning"), not a block on `new`. Never name the retro commit itself (it does not exist while you write the line; chicken-and-egg): use the pre-existing stage-6/applied commit (e.g. c28 `a006608`, applied before retro) or an existing path (e.g. `experiments/<v>/CHANGES.md`). `stopped early` (the human ended the cycle) and `rejected` (every hypothesis rejected, nothing shipped) need no commit or path and the validator ignores their tail — do NOT append a hash to look complete (c29 trailing `a613212` was needless); after the dash say what was and was not done. Safe shipped example: `RESULT: accepted change X: <numbers> — a006608` (numbers before the single `—`, hash last, nothing after).
   `new` refuses a cycle without this result (setup cycle 00 excepted). Two consecutive removed-blocker or rejected results mean no
   accepted change for two cycles: `brief` directs escalation to the human with the cause. Then `loop.py new`.

Rules that hold in every project: whoever proposes a change does not judge it (a script, a fixed judge or the human does);
a change that mentions a specific test case is overfitting — reject; an unmeasurable result (missing baseline, broken
measurement, judge unavailable) is an error to fix, never "no difference"; secrets never enter cycle files or diffs.

The loop has no end state: closing stage 7 opens the next cycle. Cycles differ in entities (problem, hypotheses, tests),
never in stages.

## The human can always get in

The loop is autonomous, never closed. Four ways in, all must keep working:

- **A message.** A message from the human outranks the current line: answer it first, in the same turn, before any
  further loop work. A question gets an answer, not a new cycle step. If it changes the plan, write it into the cycle
  file (or `loop/INBOX.md`) before continuing.
- **`loop/INBOX.md`.** Anyone may append a plain line there at any time, even while the agent is busy or unreachable.
  `status` and `tick` show unprocessed lines; they go before every other line. Every INBOX line must begin with `- [ ]` (open) or `- [x]` (done) followed by the remark; bare lines are invalid and must be repaired before acting. Act, then mark each `- [x] <what was done>`.
- **`loop/STOP`.** The brake: while the file exists `tick` is silent and no new line is taken. "Stop / pause / подожди"
  from the human → create it and confirm; "continue" → delete it.
- **`status`.** One command shows everything in flight; keep the cycle file current so that it is true.

So that these work: never sit in one long blocking call. Anything over a few minutes (measurements, builds, runs by
other agents) is started in the background and the turn returns; results are picked up on the next wake. Read
`status` at the start of every turn and after every finished background job: inbox first, then the line.

## Two roles: director and worker

One agent working alone holds both. Where an agent delegates to others (a lead model with workers), the loop belongs
to the one who delegates, never to a worker: otherwise nobody above the worker can steer it.

- **Director** (the delegating agent, or the solo agent): reads `brief` (= `status` + these rules), picks the problem
  and the hypotheses, writes the accept rule, gives the verdict, decides rollout, runs `new` / `setup` / `stop` / `go`,
  relays the human's remarks with `note`.
- **Worker**: may edit loop skill files when assigned, but never runs the loop driver or loads this skill. It gets one checkbox line (or one small stage) quoted
  in its task, does it, writes the result under the line in the cycle file, marks it, stops and reports. No next line,
  no `loop.py`, no judging of its own change.
- **Live progress**: before leaving a stage (transition to the next stage, or a long background run starting),
  append one line `handoff: <time> <stage> done — <1 line>` to `loop/LIVE.log` (append only; never edit the
  `loop/LIVE.md` snapshot). If the project has `tools/progress.py`, its poller surfaces the last handoffs in
  `loop/LIVE.md` and stamps an explicit state in both `loop/LIVE.md` and every `loop/LIVE.log` line —
  `RUNNING` (pid alive, rows flowing) | `STALLED` (pid alive, no new rows > 5 min) | `STOPPED` (pid gone,
  rows < expected) | `DONE` (rows == expected or `EXIT:` in the run log) | `IDLE` (nothing) — together with the
  alive pid(s) and last-row age; ETA appears only while `RUNNING`. Whoever stops a run writes one line with the
  reason to `<resultsdir>/STOPPED.txt` before killing it (the loop brake `loop/STOP` also counts); the poller
  then marks `STOPPED` as `stopped intentionally` with that reason. The human reads anytime via
  `tail -f loop/LIVE.log`.
- The driver commits what it writes (`new` → cycle file + health table, `note` → inbox), by explicit path. Loop files and any
  file a task hands over are the loop's: the worker commits them whole; only paths PROJECT lists as others' are off limits.
- The director never hands the loop over ("run the loop", "continue to the end"): a worker given the loop loops by
  itself and nobody above can steer it. If you are a worker and were told to run a loop, do not: report back that the
  loop must be driven by whoever called you and ask for one line.

## Line marks in a cycle file

`- [ ]` open · `- [x]` done · `- [-]` dropped (say why) · `- [?]` needs the human (state the exact question).
Only `[?]` may wait for a human; everything else is the loop's job.

## Running it

- `python3 <skill>/loop.py status` — cycle, stage, open lines.
- `python3 <skill>/loop.py tick` — for a scheduler: prints `QUIET`, `WAKE <text for the agent>` or `ASK <question for the human>`. A background holder's status file (`.measure.status.json` under `results/`, or a path on the `busy:` line) seen live and later dead makes `tick` print `WAKE Loop watchdog: <what> finished, rows <done>` once.
- `python3 <skill>/loop.py new` — open the next cycle from the template.
- `python3 <skill>/loop.py lock` — capture goal, metric and guards once; refuses an existing human-owned lock.
- `python3 <skill>/loop.py health start|end [cycle]` — manually record a snapshot only for a cycle without one, for legacy use.
- `python3 <skill>/loop.py brief` — `status` plus the director's rules; `rules` — this whole method as text; `stop [reason]` / `go` — set / clear the brake; `note TEXT` — append a remark to `loop/INBOX.md`.
- `python3 <skill>/loop.py setup` — a project that has cycles but never did cycle 0, or whose goal changed: opens a fresh `loop/cycles/00.md`; it goes before any later open cycle.
- Run from the project root (a subfolder works: the nearest parent with `loop/PROJECT.md` is used) or pass `--root DIR`.
- One agent per project at a time. Before taking a line, `status` must show `running 0`; a second agent finding work in progress stops.
- Abandon a cycle: mark every open line `[-]` with the reason, do stage 7 in one line (`RESULT: stopped early — <what was and was not done>`), `new`.
- `loop/PROJECT.md` must keep the keys `goal, metrics, measure, accept, busy` filled; a blank or deleted key blocks cycle work.
  New adapters also fill the measurement key `metric_name`, `measure_parse`, `direction` (`minimize`|`maximize`); `brief`/`status` print it (and the next queued BACKLOG item) and flag it incomplete when absent or invalid — legacy adapters without it are shown incomplete, not blocked. `brief`/`status` also run the live stage-2 scope check over dirty files and flag any outside it (no scope declared = no line).
- Agent rule (director only): end a turn only when `busy` (PROJECT.md) reports work in progress, or every open line is `[?]`.
  Otherwise do the first open line of the current stage, mark it, continue. A worker given one checkbox line is NOT this
  agent: it stops after that line and reports even when `busy` prints 0 (worker rule above), and a quoted watchdog
  `WAKE`/`Loop watchdog:` text inside its task is a director wake-up, never a new worker instruction to keep going.
- Scheduler (cron or any agent host's timer): every 3 minutes run `tick`; `WAKE` twice in a row → send the text to the agent; `ASK` → show it to the human once. A `busy` command that fails or prints anything but one number is reported as `WAKE`, never treated as idle. Where the host supports it, wire the timer as a *shell* automation running `<skill>/watchdog.py --session <director-session>` (host-side, no model): it runs `tick`, applies the WAKE-twice/ASK-once policy from `loop/.watchdog.json`, and posts the prompt to the director session via the host CLI's session-prompt API (see `watchdog.py`). Never a Code Mode (`execute`) automation — when the creating session lacks `execute` permission, every tick fails with permission denied and nothing wakes the director.
- A `[?]` line blocks its own stage only. The agent that writes it must also say the question to the human in its reply, then stop. When answered: write the answer on the line and mark it `[x]`.
- A file `loop/STOP` (any content) silences `tick` until removed: the human's brake.
- A line woken 6 times without change must be marked `[-]` (reason) or `[?]` (question): the loop never spins on one line.
- A stage's artifact is written in the cycle file as indented free text under its checkbox line (numbers, paths, verdicts), not only the mark. Checkbox lines count at any indent.
- Asked for a set number of passes → stop after the `new` that follows the last one; the open stage 1 of the next cycle is the normal resting state.
