import { test } from "node:test"
import assert from "node:assert/strict"

// Nov-direct amendments (2026-12-13, human-approved steps after the three Response
// opinions in scratchpad/reports/response-opinion-20261213.md):
// (a) handing over with [[deeper]] is MANDATORY at low confidence, on a contradictory
//     or ambiguous request, on high stakes / a caught own error, and whenever the
//     answer needs an action beyond this turn's read-only reach — never a guess.
// (b) the hand-over carries the human's message plus the context up to the hand-over:
//     the weak turn may put ONE short line before the marker saying why it hands over
//     (what is not already in the chat history the strong turn keeps seeing).
// (c) withdrawal metric, fixed in code: trailing 7 days, minimum 20 applied
//     nov-default-direct messages, hand-over share >30% OR complaint share >10%
//     (complaint = an "это глубина"-type re-ask attributable to a nov-direct turn).
// Like the other gate tests this imports the live pure core by absolute path.
// Every test below failed on the pre-amendment core.
const core = await import(new URL("../plugins/gate-core.mjs", import.meta.url).href)

const PROMPTS = [core.RESPONSE_PROMPT, core.RESPONSE_PROMPT_READ, core.RESPONSE_TAIL("Отклик · X"), core.RESPONSE_TAIL("Отклик · X", { read: true })]

test("(a) mandatory hand-over criteria are spelled out, not left to taste", () => {
  for (const p of PROMPTS) {
    assert.match(p, /MUST hand over/i, p.slice(0, 80))
    assert.match(p, /not sure you can answer correctly|low confidence/i)
    assert.match(p, /contradictory|ambiguous|two readings/i)
    assert.match(p, /beyond|action\b[^.]*read-only|change|command/i)
    assert.match(p, /high stakes|serious consequences|your own mistake|caught yourself/i)
  }
})

test("(b) hand-over carries one short why-line; the chat up to the hand-over stays with it", () => {
  for (const p of [core.RESPONSE_PROMPT, core.RESPONSE_PROMPT_READ]) {
    assert.match(p, /one short line saying why/i)
    assert.match(p, /history up to the hand-over|context up to the hand-over/i)
    assert.doesNotMatch(p, /nothing else: `\[\[deeper\]\]`/)
  }
  // the marker still reads with a reason line before it (existing hop contract)
  assert.equal(core.isEscalation("нужен файл, которого тут нет.\n[[deeper]]\n\nОтклик · X"), true)
  assert.equal(core.isEscalation("[[deeper]]\n\nОтклик · X"), true)
})

test("(c) withdrawal metric constants are the precise ones", () => {
  assert.deepEqual({ ...core.NOV_WITHDRAW }, { windowDays: 7, minMsgs: 20, hopShareMax: 0.3, complaintShareMax: 0.1 })
})

test("(c) novWithdrawal: below 20 applied never withdraws; >30% hops or >10% complaints withdraws", () => {
  const m = core.novWithdrawal
  assert.equal(m({ applied: 19, hops: 19, complaints: 19 }).withdraw, false)
  assert.equal(m({ applied: 19, hops: 19, complaints: 19 }).cause, "below-min")
  const atBar = m({ applied: 20, hops: 6, complaints: 2 }) // exactly 30% / 10%: not over
  assert.equal(atBar.withdraw, false)
  assert.equal(atBar.hopShare, 0.3)
  assert.equal(atBar.complaintShare, 0.1)
  const hop = m({ applied: 20, hops: 7, complaints: 0 })
  assert.equal(hop.withdraw, true)
  assert.equal(hop.cause, "hop-share")
  const comp = m({ applied: 100, hops: 10, complaints: 11 })
  assert.equal(comp.withdraw, true)
  assert.equal(comp.cause, "complaint-share")
  assert.equal(m({ applied: 0, hops: 0, complaints: 0 }).withdraw, false)
})
