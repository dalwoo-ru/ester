import assert from "node:assert/strict"
import { readFileSync, existsSync } from "node:fs"
import { test } from "node:test"
import { stripTypeScriptTypes } from "node:module"
import vm from "node:vm"

test("Judge is a hidden non-callable holder, never a builder slot or gate input", () => {
  const source = readFileSync(new URL("../plugins/roles.ts", import.meta.url), "utf8")
  const block = source.slice(source.indexOf("const isolatedRun ="), source.indexOf("type Model ="))
  const api = vm.runInNewContext(stripTypeScriptTypes(block) +
    "\n;({HOLDER_AGENTS, stripHiddenAgents, slotRoutes, BUILDER_SLOT})", {process: {env: {}}})
  assert.ok(api.HOLDER_AGENTS.has("judge"))
  assert.equal(api.HOLDER_AGENTS.has("builder-1"), false)
  assert.equal(api.stripHiddenAgents("- judge: Judge\n- builder: Worker"), "- builder: Worker")
  assert.equal(api.BUILDER_SLOT.test("judge"), false)
  const slots = Array.from({length: 9}, (_, i) => ({id: `builder-${i+1}`, model: `test/m${i+1}`}))
  assert.equal(JSON.stringify(api.slotRoutes([...slots, {id: "judge", model: "openai/gpt-6-astra"}])),
    JSON.stringify(slots.map(s => s.model)))
  assert.match(source, /if \(explicit && HOLDER_AGENTS.has\(explicit\)\) throw new Error\(DENY_HOLDER\(explicit\)\)/)
  const gate = readFileSync(new URL("../plugins/gate.ts", import.meta.url), "utf8")
  assert.doesNotMatch(gate, /(?:agents|agent|role)\s*(?:\?\.)?\s*\[\s*["']judge["']/)
})

// Naming freeze (2026-12-14, scratchpad/reports/naming-orchestrator-20261214.md):
// `weak` is a stale term — the Ester part is Response (the quick-answer turn), the
// delegated workers are builders. Every remaining `weak` in the scanned source is a
// frozen legacy use (old Roles row id, `weak-direct` wire/ledger route, GATE_WEAK_*
// settings, legacy cfg keys, weak-solo config alias, or the generic verb "weakens").
// This guard freezes the exact per-file counts: a NEW weak use fails here; the
// post-c27 deploy rename lowers the counts file by file (see the report's deploy plan).
const FROZEN = {
  "../agents/orchestrate.md": 1,
  "../agents/orchestrator.md": 1,
  "../agents/builder.md": 0,
  "../agents/probe.md": 0,
  "../plugins/gate-core.mjs": 88, // hard-rules #16 + nofactory: legacy timeoutWeakChars key and factory fallback entry removed. Pre-existing drift at HEAD was 91 vs frozen 88; updated to the true count.
  "../plugins/gate.ts": 105, // nofactory targetFor rewrite removed one legacy use; +2 legacy row-field accesses in the answeringRole call (Response mark-part fix)
  "../plugins/roles.ts": 20,
  "../plugins/ctx-gate.ts": 1, // protocol value returned by gate.ts __gateRole ("weak" = gate-response turn) to skip context-mode tool hooks
  "../plugins/model-probe.ts": 0,
  "../plugins/ester-core.mjs": 0,
  "../../runner/run.py": 3,
  "../../runner/measure4.py": 3,
  "../../runner/roles.py": 2,
  "../../runner/metrics.py": 0,
  "../../runner/score.py": 18,
  "../../runner/strongctl.py": 0,
  "../../runner/replay.py": 0,
  "../../runner/measure4.md": 2,
  "../../runner/README.md": 0,
  "../DELEGATION.md": 0,
}

test("no new `weak` outside the frozen legacy allowlist (per-file counts)", () => {
  for (const [rel, want] of Object.entries(FROZEN)) {
    if (!existsSync(new URL(rel, import.meta.url))) continue // the public snapshot carries no runner/ — counted in the author's tree
    const text = readFileSync(new URL(rel, import.meta.url), "utf8")
    const got = (text.match(/weak/gi) ?? []).length
    assert.equal(got, want, `${rel}: weak occurrences ${got} != frozen ${want} — new weak use, or a rename: update FROZEN + the report`)
  }
})

test("Depth target pins: orchestrate = one prompt source, auto = its alias, orchestrator = legacy fallback only", () => {
  const roles = readFileSync(new URL("../plugins/roles.ts", import.meta.url), "utf8")
  assert.match(roles, /const ORCHESTRATOR_AGENT = "orchestrate"/)
  assert.match(roles, /const AUTO_AGENT = "auto"/)
  assert.match(roles, /const LEGACY_ORCHESTRATOR_AGENT = "orchestrator"/)
  assert.match(roles, /agent === ORCHESTRATOR_AGENT \|\| agent === AUTO_AGENT \|\| agent === LEGACY_ORCHESTRATOR_AGENT/)
  const legacy = readFileSync(new URL("../agents/orchestrator.md", import.meta.url), "utf8")
  assert.match(legacy, /^mode: subagent$/m, "legacy orchestrator agent file is hidden subagent, not primary")
  assert.match(legacy, /^hidden: true$/m)
  const primary = readFileSync(new URL("../agents/orchestrate.md", import.meta.url), "utf8")
  assert.match(primary, /^mode: primary$/m)
  assert.doesNotMatch(primary, /^hidden:/m)
})
