import test from "node:test"
import assert from "node:assert/strict"
import { isSigned } from "../plugins/ester-core.mjs"

test("provider/free aliases share signed family identity", () => {
  const state = { signed: { "opencode-go/muse-ember-1.1-free": { name: "Muse Ember 1.1 Free" } } }
  assert.equal(isSigned(state, "commandcode/meta/muse-ember-1.1:free", "Muse Ember 1.1 Free"), true)
})

test("a changed display name remains unsigned", () => {
  const state = { signed: { "opencode-go/muse-ember-1.1-free": { name: "Muse Ember 1.1 Free" } } }
  assert.equal(isSigned(state, "commandcode/meta/muse-ember-1.1:free", "Different model"), false)
})
