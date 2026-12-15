import assert from "node:assert/strict"
import { test } from "node:test"
import { rig } from "./gate-rig.mjs"

// BACKLOG rank 190 (2026-12-15): an empty Roles read (cold start, rows not loaded yet) must not be
// cached for 3 s. Before the fix the first turn cached `{}` and the next turn inside the window
// still saw no Response row → no weak target → deep / `provider.unknown auto` in isolated rigs.

test("empty role rows are not cached: rows that appear right after are used on the next message", async () => {
  const roles = {}
  const gate = await rig({ roles })
  const first = await gate.send("human", "почему небо синее?")
  assert.equal(first.metadata.gate.route, "deep", "no Response row yet → deep")
  roles.depth = "claude-agent/sonnet"
  roles.response = "opencode-go/muse-ember-1.1-free"
  const second = await gate.send("human", "почему трава зелёная?")
  assert.equal(second.metadata.gate.route, "direct", "rows loaded within the 3 s window are seen at once")
  gate.stop()
})

test("non-empty role rows are still cached for the 3 s window", async () => {
  const roles = { depth: "claude-agent/sonnet", response: "opencode-go/muse-ember-1.1-free" }
  const gate = await rig({ roles })
  const first = await gate.send("human", "почему небо синее?")
  assert.equal(first.metadata.gate.route, "direct")
  delete roles.response
  const second = await gate.send("human", "почему трава зелёная?")
  assert.equal(second.metadata.gate.route, "direct", "a loaded row survives a later read inside the window")
  gate.stop()
})
