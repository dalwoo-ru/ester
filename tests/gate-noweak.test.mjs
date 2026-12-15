import assert from "node:assert/strict"
import { test } from "node:test"
import { rig } from "./gate-rig.mjs"
import { DEFAULTS } from "../plugins/gate-core.mjs"

// Human-approved 2026-12-14: no factory weak fallback. targetFor = Response row
// if unpaused, else the explicit GATE_WEAK_MODELS env list, else none → strong
// (Depth). Builder slots are never a gate target.

test("factory fallback removed: DEFAULTS.weakModels is empty", () => {
  assert.deepEqual(DEFAULTS.weakModels, [])
})

test("response row paused → strong route, never the factory haiku fallback", async () => {
  const gate = await rig({
    roles: { depth: "claude-agent/sonnet", response: "opencode-go/muse-ember-1.1-free" },
    pausedRoutes: ["opencode-go/muse-ember-1.1-free"],
  })
  const event = await gate.send("human", "почему небо синее?")
  assert.equal(event.metadata.gate.route, "deep")
  assert.ok(!gate.calls.switchModel.some(({ model }) => model.id === "haiku"),
    "no switch to the removed factory fallback")
  gate.stop()
})

test("explicit GATE_WEAK_MODELS env list is still honored when the Response row is paused", async () => {
  const gate = await rig({
    roles: { depth: "claude-agent/sonnet", response: "opencode-go/muse-ember-1.1-free" },
    pausedRoutes: ["opencode-go/muse-ember-1.1-free"],
    rigEnv: { GATE_WEAK_MODELS: "fixture/env-model,fixture/second" },
  })
  const event = await gate.send("human", "почему небо синее?")
  assert.equal(event.metadata.gate.route, "direct")
  assert.ok(gate.calls.switchModel.some(({ model }) => model.id === "env-model"))
  gate.stop()
})
