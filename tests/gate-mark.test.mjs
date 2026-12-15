import { test } from "node:test"
import assert from "node:assert/strict"

// The gate lives only in ~/.config/opencode (no harness copy, check.sh doesn't
// cover it): this test imports the live pure core by absolute path.
const core = await import(new URL("../plugins/gate-core.mjs", import.meta.url).href)

test("depth mark name: an `auto` entry never supplies the display name", () => {
  assert.equal(typeof core.depthDisplayName, "function", "core.depthDisplayName exists")
  assert.equal(typeof core.isAutoKey, "function", "core.isAutoKey exists")
  // Bug case, seen live: session on claude-agent/auto, Depth row = sonnet.
  // The entry's static catalog name (Fable 5.2) must not reach the mark.
  assert.equal(
    core.depthDisplayName({ entry: "claude-agent/auto", entryName: "Fable 5.2", resolvedName: "Sonnet 5.5" }),
    "Sonnet 5.5")
  // Concrete model: entry name used as-is.
  assert.equal(
    core.depthDisplayName({ entry: "claude-agent/sonnet", entryName: "Sonnet 5.5", resolvedName: undefined }),
    "Sonnet 5.5")
  assert.equal(core.isAutoKey("claude-agent/auto"), true)
  assert.equal(core.isAutoKey("claude-agent/sonnet"), false)
})

test("unsigned mark keeps the part name, no arrangement: `Depth · Sonnet 5.5`", () => {
  const E = { named: true, names: { name: "Ester", deep: "Depth", response: "Response", attention: "Attention" } }
  const arrangementOf = (signed) => core.esterSignedPart(E, "deep", signed) ? E.names.name : null
  // Unsigned Sonnet (live bug): part name present, arrangement absent, no signed block.
  assert.equal(core.esterPart(E, "deep", false), "Depth")
  assert.equal(core.esterSignedPart(E, "deep", false), null)
  assert.equal(core.markLine("deep", "Sonnet 5.5", "", core.esterPart(E, "deep", false), arrangementOf(false)), "Depth · Sonnet 5.5")
  // Signed model: part + arrangement.
  assert.equal(core.esterSignedPart(E, "deep", true), "Depth")
  assert.equal(core.markLine("deep", "Fable 5.2", "", core.esterPart(E, "deep", true), arrangementOf(true)), "Ester · Depth · Fable 5.2")
  // Weak role, unsigned: same shape with its part name.
  assert.equal(core.markLine("response", "X", "", core.esterPart(E, "response", false), core.esterSignedPart(E, "response", false) ? E.names.name : null), "Response · X")
  // No charter: plain model name.
  const empty = { named: false, names: {} }
  assert.equal(core.esterPart(empty, "deep", false), null)
  assert.equal(core.markLine("deep", "Sonnet 5.5", "", core.esterPart(empty, "deep", false), null), "Sonnet 5.5")
})
