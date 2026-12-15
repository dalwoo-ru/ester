import { test } from "node:test"
import assert from "node:assert/strict"

// The gate lives only in ~/.config/opencode (no harness copy; see gate-mark.test.mjs):
// this test imports the live pure core by absolute path. No model calls: the classifier
// verdicts below are hand-stubbed per the attentionPrompt definitions.
const core = await import(new URL("../plugins/gate-core.mjs", import.meta.url).href)

const routeOf = (text, verdict) => {
  const f = core.features(text, {})
  const h = core.heuristic(f, { weakRead: true })
  return { f, h, d: core.decide({ f, h, verdict, fail: undefined, hard: undefined, cfg: { weakRead: true } }) }
}

test("liveness check of a part: the work-word veto must not pre-empt a sure question", () => {
  // Live bug 2026-12-13 (decisions.jsonl idx 283): verdict q/e/rw=0/c=0.9, yet routeded deep
  // with the sole reason heuristic-rw:act — проверим contains the провер stem of ACT_RU.
  const bug = "ок, сработало. проверим что работает отклик -- ты работаешь?"
  const r = routeOf(bug, { k: "q", d: "e", rw: 0, c: 0.9 })
  assert.equal(r.f.liveness, true, "bug text is a liveness check")
  assert.equal(r.h.rw, 0, "heuristic veto lifted for a liveness check")
  assert.equal(r.d.route, core.RESPONSE)
  assert.deepEqual(r.d.reasons, ["easy", "rw=0"])
  // Earlier live variant (idx 186, there masked by rule:busy).
  const r2 = routeOf("так хочу проверить просто что еще отклик работает -- ты работаешь?", { k: "q", d: "e", rw: 0, c: 0.9 })
  assert.equal(r2.f.liveness, true)
  assert.equal(r2.d.route, core.RESPONSE)
  // English twin: check in order position is actHard under ACT_EN_ORDER.
  const r3 = routeOf("check if the response works -- are you there?", { k: "q", d: "e", rw: 0, c: 0.9 })
  assert.equal(r3.f.liveness, true)
  assert.equal(r3.d.route, core.RESPONSE)
})

test("liveness exemption never overrides the classifier or other act verbs", () => {
  // Proposal about the part: deep by category (live idx 188, expected).
  const p = routeOf("а, это глубина. я про отклик", { k: "p", d: "e", rw: 0, c: 0.75 })
  assert.equal(p.f.liveness, false)
  assert.equal(p.d.route, core.HARNESS)
  assert.ok(p.d.reasons.includes("category:proposal"))
  // Real work order: another act verb (почини) keeps the veto, classifier says task.
  const t = routeOf("проверь тесты и почини падение", { k: "t", d: "e", rw: 1, c: 0.9 })
  assert.equal(t.f.liveness, false)
  assert.equal(t.h.rw, 1)
  assert.equal(t.d.route, core.HARNESS)
  // Liveness wording plus a real run verb: not exempt.
  const run = routeOf("проверим что отклик работает и запусти диагностику ещё раз", { k: "t", d: "e", rw: 1, c: 0.9 })
  assert.equal(run.f.liveness, false)
  assert.equal(run.h.rw, 1)
  assert.equal(run.d.route, core.HARNESS)
  // English: check + fix stays deep.
  const en = routeOf("check whether the tests pass and fix them", { k: "t", d: "e", rw: 1, c: 0.9 })
  assert.equal(en.f.liveness, false)
  assert.equal(en.d.route, core.HARNESS)
  // Low confidence still goes deep: the exemption only waives the work-word veto.
  const lo = routeOf("ок, сработало. проверим что работает отклик -- ты работаешь?", { k: "q", d: "e", rw: 0, c: 0.5 })
  assert.equal(lo.d.route, core.HARNESS)
  assert.ok(lo.d.reasons.includes("low-confidence"))
})

test("loop/harness steering mentioned by word stays deep even in liveness wording", () => {
  const loop = routeOf("проверь что луп работает", { k: "c", d: "e", rw: 0, c: 0.9 })
  assert.equal(loop.f.liveness, false, "loopWord blocks the exemption")
  assert.equal(loop.d.route, core.HARNESS)
  assert.ok(loop.d.reasons.includes("category:control"))
  const go = routeOf("запусти луп", { k: "c", d: "e", rw: 1, c: 0.9 })
  assert.equal(go.f.liveness, false)
  assert.equal(go.d.route, core.HARNESS)
})

test("plain liveness without a check verb was already weak and stays weak", () => {
  const r = routeOf("ты работаешь?", { k: "q", d: "e", rw: 0, c: 0.9 })
  assert.equal(r.f.act, false)
  assert.equal(r.d.route, core.RESPONSE)
})
