# Cycle 0 — setup (once per project; fills loop/PROJECT.md)

## 1 GOAL
- [?] human states the goal in one sentence: what should get better and for whom (the only thing the loop cannot invent). Already stated in the request → write it here verbatim and mark `[x]`, do not ask again
- [ ] goal restated as an observable outcome; human's standing limits collected (budget, forbidden actions, what needs a word from them). None stated → write the defaults: no spending, nothing destructive or outward-facing, work only inside the project

## 2 METRICS
- [ ] main metric: a number that moves when the goal is served; how it is computed; why it cannot be gamed cheaply
- [ ] no number exists (research, writing, design) → judged metric: a fixed set of cases, a rubric with weights and a stated failure, a fixed judge (model + rubric version) that is never the one proposing changes; part of the rubric checked by program (facts, links, counts)
- [ ] guards: 2-4 numbers or checks that must not get worse (quality, time, cost, behaviour the human relies on)

## 3 MEASUREMENT
- [ ] the thing being improved (`base`) and how a variant is made (copy + one change)
- [ ] a command that measures a variant end to end and stores raw results; a fast set (minutes) and a slow set (confidence); the PROJECT measurement key filled alongside it: `metric_name` (one token), `measure_parse` (JSON key/path in that output, or `judged`), `direction` (`minimize`|`maximize`) — `brief`/`status` print this key
- [ ] cases split in two: `work` (seen while inventing changes) and `holdout` (used only in SELECT, never read when proposing)
- [ ] `busy` command: plain shell on one line in PROJECT.md (no backticks or quotes around it), run as is from the project root, must print exactly one integer, 0 = idle; e.g. `pgrep -f '[m]easure.py' | wc -l` (brackets keep it from matching itself)

## 4 BASELINE
- [ ] judged metric only: the same output judged 3 times; judge spread recorded and added to the spread below
- [ ] base measured >=3 times (each measurement = the median of several runs); record spread = (max − min) / median and paired base-vs-base effect SE, conditions and raw results for this window/model; remeasure noise once per window/model change
- [ ] two known-worse variants measured, one grossly worse and one mildly (~10 %): the metric must show both (else the metric or the tests are wrong -> back to 2); and a check that a variant cannot win by cheating (e.g. data it has not seen)

## 5 RULES
- [ ] Once goal, metric and guards are finalized, director runs `loop.py lock` once; loop/GOAL.lock is human-owned and never rewritten by the loop
- [ ] precommit primary direction and acceptance threshold: favorable effect > 2 × base-vs-base SE on work, holdout within its stated limit, every guard holds; within ±2 × SE director judgement may accept only if allowed and no precommitted secondary metric worsens, with reasons per metric in stage 5; unfavorable effect beyond noise or failed guard rejects; missing evidence is an error. Set `judgement: allowed` (default) or `forbidden`; define secondary metrics and no-worsening criteria, rollout, live check, rollback command
- [ ] loop/PROJECT.md has no `<...>` placeholders left; first problem candidates in loop/BACKLOG.md as the ordered queue (rank, status: queued)
