import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"

const source = readFileSync(new URL("../plugins/model-probe.ts", import.meta.url), "utf8")
const roles = readFileSync(new URL("../plugins/roles.ts", import.meta.url), "utf8")
const temp = mkdtempSync(join(realpathSync(tmpdir()), "probe-test-"))
writeFileSync(join(temp, "model-probe.ts"), source
  .replace('import { Plugin } from "@opencode/plugin"', "const Plugin = { define: value => value }")
  .replace('import { Database } from "bun:sqlite"', "const Database = undefined"))
const probe = await import(pathToFileURL(join(temp, "model-probe.ts")))

test("slots: 00:00, 04:00, 08:00, 12:00, 16:00, 20:00 UTC", () => {
  const at = (h, m = 0) => Date.UTC(2026, 11, 10, h, m)
  assert.equal(probe.SLOT_HOURS, 4)
  assert.equal(probe.slotStart(at(0)), at(0))
  assert.equal(probe.slotStart(at(3, 59)), at(0))
  assert.equal(probe.slotStart(at(4)), at(4))
  assert.equal(probe.slotStart(at(7, 59)), at(4))
  assert.equal(probe.slotStart(at(12, 31)), at(12))
  assert.equal(probe.slotStart(at(23, 59)), at(20))
  assert.equal(probe.nextSlot(at(0)), at(4))
  assert.equal(probe.nextSlot(at(3, 59)), at(4))
  assert.equal(probe.nextSlot(at(4)), at(8))
  assert.equal(probe.nextSlot(at(12, 31)), at(16))
  assert.equal(probe.nextSlot(at(20)), Date.UTC(2026, 11, 11, 0))
  assert.equal(probe.nextSlot(at(23, 59)), Date.UTC(2026, 11, 11, 0))
})

test("pool: every route of the roles table once, in priority order", () => {
  const ids = probe.pool(roles).map(route => route.id)
  assert.deepEqual(ids.slice(0, 9), [
    "openai/gpt-6.1-terra", "opencode-go/muse-ember-1.1-free", "commandcode/meta/muse-ember-1.1:free",
    "opencode-go/beam-contributor", "commandcode/reflection/beam-contributor:free",
    "opencode-go/subq-savant-1.4-free", "commandcode/subquadratic/subq-savant-1.4:free",
    "opencode-go/muse-spark-1.3-contributor", "commandcode/meta/muse-spark-1.3-contributor"])
  assert.equal(new Set(ids).size, ids.length)
  const table = JSON.parse(roles.match(/const MODEL_TABLE = ([\s\S]*?)\n\/\/ MODEL_TABLE_END/)[1])
  assert.equal(ids.length, table.models.flatMap(model => model.routes).length)
  assert.equal(probe.pool(roles).find(route => route.id === "openai/gpt-6.1-terra").quota, "quota:chatgpt")
  assert.deepEqual(probe.pool("no table here"), [])
})

test("empty probe pool is an error, never a completed slot", () => {
  assert.throws(() => probe.requirePool([]), /pool is empty/)
})

test("decide: refused → paused to the next check; answered → model and its group freed; no verdict → untouched", () => {
  const routes = [
    { id: "a/luna", quota: "quota:chatgpt" }, { id: "go/ember", quota: "quota:go-free" },
    { id: "go/beam", quota: "quota:go-free" }, { id: "go/spark", quota: "quota:go" }, { id: "cc/ds", quota: "cc/ds" },
  ]
  const now = Date.UTC(2026, 11, 10, 1, 30)
  const { pause, clear } = probe.decide(routes, new Map([
    ["a/luna", "ok"], ["go/ember", "ok"], ["go/beam", "fail"], ["go/spark", "fail"], ["cc/ds", "unknown"],
  ]), now)
  const next = Date.UTC(2026, 11, 10, 4)
  assert.deepEqual(pause, [["go/beam", next], ["go/spark", next]])
  assert.deepEqual(clear.sort(), ["a/luna", "go/ember", "quota:chatgpt", "quota:go-free"])
  assert.ok(!clear.includes("quota:go") && !clear.includes("cc/ds"))
})

test("enabled: off under a measurement pin, isolated state or an explicit 0", () => {
  assert.equal(probe.enabled({}), true)
  assert.equal(probe.enabled({ OPENCODE_ROLES_PROBE: "0" }), false)
  assert.equal(probe.enabled({ OPENCODE_ROLES_TIER_PIN: "gamma" }), false)
  assert.equal(probe.enabled({ XDG_STATE_HOME: "/tmp/x" }), false)
  assert.equal(probe.enabled({ XDG_STATE_HOME: "/tmp/x", OPENCODE_ROLES_PROBE: "1" }), true)
  assert.equal(probe.enabled({ XDG_STATE_HOME: "/tmp/x", OPENCODE_ROLES_PROBE: "1", OPENCODE_ROLES_TIER_PIN: "beta" }), false)
})
