import assert from "node:assert/strict"
import { test } from "node:test"
import { rig, sleep } from "./gate-rig.mjs"

// c26 P2 journal-v2 shadow tests, base/live form: the hard rule used here is `too-long` (>6000 chars) because
// `busy` is classified since softroute (its verdict already lands in the decision row, so no shadow fires).
// The full r25-lineage shadow suite stays in experiments/r26-p2-shadow/harness/tests/gate-shadow.test.mjs.

const LONG = "```\nпросто текст без сигналов\n```\n".repeat(250) // >6000 chars, code signal only (hard-rules #16): too-long fires via f.code, while heuristic rw stays 0 so the classifier verdict still routes direct as shadow

test("journal-v2 shadow: a too-long message routes by the hard rule at once; the classifier verdict lands later as a shadow-verdict row only", async () => {
  let release
  const gate = await rig({ classifier: () => new Promise(resolve => { release = () => resolve("d=l rw=0 c=0.95") }) })
  const started = Date.now()
  const event = await gate.send("human", LONG)
  assert.ok(Date.now() - started < 1000, "hook must not wait for the shadow classifier")
  assert.deepEqual([event.metadata.gate.route, event.metadata.gate.source], ["deep", "rule:too-long"])
  assert.equal(gate.ledger().filter(row => row.at === "shadow-verdict").length, 0)
  release(); await sleep(50)
  const shadow = gate.ledger().find(row => row.at === "shadow-verdict")
  assert.ok(shadow, "shadow row written after the hanging classifier resolves")
  assert.equal(shadow.hard, "too-long")
  assert.deepEqual(shadow.verdict, { d: "e", rw: 0, c: 0.95 })
  assert.equal(shadow.shadowRoute, "direct")
  const decision = gate.decisions().at(-1)
  assert.equal(decision.id, shadow.id)
  assert.deepEqual([decision.route, decision.verdict, decision.confSrc], ["deep", null, "rule:too-long"]) // applied route untouched
  gate.stop()
})

test("journal-v2 shadow: a throwing classifier on a too-long message still leaves an explicit fail row, route unchanged", async () => {
  const gate = await rig({ classifier: () => { throw new Error("provider down") } })
  const event = await gate.send("human", LONG)
  assert.equal(event.metadata.gate.source, "rule:too-long")
  await sleep(50)
  const shadow = gate.ledger().find(row => row.at === "shadow-verdict")
  assert.ok(shadow, "fail marker row, never silently absent")
  assert.equal(shadow.verdict, null)
  assert.equal(shadow.shadowVerdict, null)
  assert.ok(shadow.fail, "explicit fail marker")
  assert.equal(gate.decisions().at(-1).route, "deep")
  gate.stop()
})
