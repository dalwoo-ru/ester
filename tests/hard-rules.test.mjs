import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { DEFAULTS, decide, features, hardRule, heuristic } from "../plugins/gate-core.mjs"

// Regressions for scratchpad/reports/hard-rules-audit-20261214.md items 6, 7/15, 10, 16.

test("check.sh runs unit tests only; live-copy diffs live in deploy-check.sh (#6)", () => {
  const check = readFileSync(new URL("./check.sh", import.meta.url), "utf8")
  assert.doesNotMatch(check, /diff -qr|cmm? -s .*\.config\/opencode|cmp -s/)
  const deploy = readFileSync(new URL("./deploy-check.sh", import.meta.url), "utf8")
  assert.match(deploy, /diff -qr (?:-x orchestrator\.md )?(?:harness\/)?agents/)
  assert.match(deploy, /roles\.ts/)
  assert.match(deploy, /loop\.py/)
})

test("gate: too-long needs a work/project signal; legacy timeoutWeakChars gone (#16)", () => {
  assert.equal(DEFAULTS.timeoutWeakChars, undefined)
  const greeting = "привет, как дела? ".repeat(400) // >6000 chars, nothing to do
  assert.equal(hardRule(features(greeting)), undefined)
  const work = "почини баг в репозитории ".repeat(400)
  assert.equal(hardRule(features(work)), "too-long")
  // the busy-masked re-derivation in decide() follows the same signal rule (#16)
  const f = features(greeting)
  const d = decide({ f, h: heuristic(f), verdict: null, fail: undefined, hard: "busy", cfg: {} })
  assert.notEqual(d.source, "rule:too-long")
})

test("orchestrator entry points: differences table present, permissions enforced by plugin only (#7/#15)", () => {
  for (const file of ["orchestrator.md", "orchestrate.md"]) {
    const text = readFileSync(new URL(`../agents/${file}`, import.meta.url), "utf8")
    assert.match(text, /Entry-point differences/, file)
    assert.doesNotMatch(text, /^permissions:/m, file)
    assert.match(text, /plugins\/roles\.ts/, file)
  }
})

test("builder.md pinned to no single model literal (#10)", () => {
  const text = readFileSync(new URL("../agents/builder.md", import.meta.url), "utf8")
  assert.doesNotMatch(text, /^model:/m)
})
