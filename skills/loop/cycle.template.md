# Cycle {N}

## 0 HYGIENE
- [ ] Check rule-file facts still hold and every rule has a purpose and owner; dated locks over 24 hours → ask the human; merge duplicates
- [ ] Prune backlog; clean dead workspace directories, probes and processes, never others' uncommitted files
- [ ] Fix at the rule any rule a worker tripped on last cycle

## 1 PROBLEM
- [ ] one problem: metric, value now (source), target, guards, why now; from the BACKLOG queue take the lowest rank whose status is queued (mark that line picked), unless the human or stage 7 says otherwise
- [ ] base-vs-base noise floor measured once per window/model change (including setup): paired effect SE, conditions and raw results; reuse within that window/model
- [ ] minimum result: smallest deliverable this cycle ships for sure (artifact + how verified), sized to fit cycle

## 2 HYPOTHESES
- [ ] ≥5 candidates listed below (change · expected effect · test cost · risk), ARCHIVE checked, top ones picked
- [ ] every picked hypothesis lists its edit scope (the backticked files/dirs it may touch — nothing outside it; grow it only by amending this line with a reason); leftover candidates go to the BACKLOG queue with rank and status; NEAR_MISS lines in ARCHIVE may be combined into one picked hypothesis, stated as combined

## 3 TESTS
- [ ] per picked hypothesis: check that measures it (existing or new + paired control)
- [ ] check can finish inside the cycle: write estimated wall time; too long → shrink problem or check, never skip
- [ ] precommit effect direction, numeric threshold (> 2 × base-vs-base SE), holdout, guards, secondary metrics and no-worsening criteria; judgement allowed by default unless PROJECT forbids; the primary value is extracted by the PROJECT measurement key (metric_name, measure_parse, direction — judged when parse says judged), precommitted and never re-picked after results

## 4 RUN
- [ ] baseline measured in the same window as variants
- [ ] every picked variant measured

## 5 SELECT
- [ ] verdict + one line of evidence per hypothesis (work result, holdout result, guards)
- [ ] favorable primary effect > 2 × SE → accept by number if holdout and guards hold; within ±2 × SE → director may accept only if judgement allowed, holdout and all guards hold and no secondary worsens; record `JUDGEMENT: <reasons per metric>` and decision (variance, wall, quality, simplicity, rollout cost as applicable); unfavorable effect beyond noise or failed guard → reject; missing evidence → error
- [ ] within ±2 × SE, holdout and guards hold, every precommitted secondary metric non-negative, but not accepted → NEAR_MISS, not rejected: evidence line tagged NEAR_MISS and the variant kept (path recorded) for later combination
- [ ] unfinished run / missing verification ≠ reject: resolve blocker in-cycle by finishing, shrinking sample, or independent reviewer now

## 6 ROLLOUT
- [ ] accepted changes in base and live: backup, apply, live check, rollback command recorded; "nothing accepted" only with a shipped blocker fix that enables next cycle's acceptance; before rollout brief/status live scope check shows no file outside the stage-2 scope (amend that scope line with a reason, or revert outside edits — a diff outside scope never rolls out silently)

## 7 RETRO
RESULT: <accepted change [name] | minimum result | removed blocker | stopped early | rejected> — <see note below>
<!-- RESULT note (delete this comment when filling the line; validator = loop.py cycle_result): a RESULT line with a known kind is the hard gate; a missing/malformed artifact only warns in brief. shipped kinds (accepted change/minimum result/removed blocker) should end with "— <single existing token>" as the LAST token: an existing project path or a 7-40 hex commit that already exists now (the stage-6/applied commit, never this retro commit itself, never trailing prose/punctuation, no second "—" before it; use ";" or ":"). stopped early/rejected need no token: free text after the dash, no hash appended. -->
- [ ] nothing accepted in this and the two previous cycles → the cause is the metric, the tests or the problem choice, not bad luck: fix that first (re-measure the spread, check the known-worse variants still show)
- [ ] rejected → ARCHIVE; NEAR_MISS → ARCHIVE tagged NEAR_MISS with effect, SE, secondary results and variant path, kept combinable in a later cycle and re-gated there as one combined variant on fresh measurement (a NEAR_MISS alone never satisfies RESULT); useless tests removed; new problems → BACKLOG queue (rank, status); PROJECT rules revised if needed
