import { test } from "node:test"
import assert from "node:assert/strict"

// Widened Response share (2026-12-14, human-approved): every human message whose intent is a
// question that does not lead to an action (no write/run/change/delegate request) goes to
// Response first — including questions about the harness / loop / Ester state. Response is
// read-only and MUST hand over with [[deeper]] when it lacks the facts, has low confidence in
// its own answer, or a correct answer needs an action beyond its reach (the first message and
// the history up to the hand-over are carried by the existing hop). Still Depth: task,
// proposal, unclear, a low-confidence NON-question, a work verb in order position, watchdog,
// <background-result>, /cmd, and control intent that STEERS (stop/pause/go/loop edit) — a
// control-question goes to Response, a control-command stays Depth. Safety/rights unchanged
// (loop/** stays denied to the weak turn; it answers loop questions from the chat or hops).
// Like the other gate tests this imports the live pure core by absolute path; classifier
// verdicts are hand-stubbed. The widening tests below failed on the pre-widening core.
const core = await import(new URL("../plugins/gate-core.mjs", import.meta.url).href)

const routeOf = (text, verdict, opt = {}) => core.routeText(text, verdict, { cfg: { weakRead: true }, ...opt })

test("control-question → Response, control-command (steer) stays Depth", () => {
  // a question ABOUT the loop/harness, stored under the old c label (classifier miss / legacy row):
  // interrogative, no actHard → Response (hops inside Response when the facts are not in the chat)
  const cq = routeOf("что с лупом?", { k: "c", d: "e", rw: 1, c: 0.85 })
  assert.equal(cq.route, core.RESPONSE)
  assert.equal(cq.layer, "question-widen")
  assert.ok(cq.reasons.includes("advisory-category:control"), JSON.stringify(cq.reasons))
  assert.equal(routeOf("а он работает? и вообще как распределяются сообщения?", { k: "c", d: "e", rw: "r", c: 0.85 }).route, core.RESPONSE)
  // the same words as a steering command stay Depth
  assert.equal(routeOf("запусти луп", { k: "c", d: "e", rw: 1, c: 0.9 }).route, core.HARNESS)
  assert.equal(routeOf("стоп, пауза лупа", { k: "c", d: "e", rw: 1, c: 0.9 }).route, core.HARNESS)
  assert.equal(routeOf("продолжай луп дальше", { k: "c", d: "e", rw: 1, c: 0.9 }).route, core.HARNESS)
  // a check-verb imperative about the loop, no question mark: steering/inspect command, not a question
  const cmd = routeOf("проверь что луп работает", { k: "c", d: "e", rw: 0, c: 0.9 })
  assert.equal(cmd.route, core.HARNESS)
  assert.ok(cmd.reasons.includes("category:control"), JSON.stringify(cmd.reasons))
})

test("hard / needs-facts / low-confidence QUESTIONS go to Response (hop is the safety net)", () => {
  // d=h question: previously deep on model-d=h alone
  const hard = routeOf("почему отклонили гипотезу про n-slim?", { k: "q", d: "h", rw: 0, c: 0.85 })
  assert.equal(hard.route, core.RESPONSE)
  assert.equal(hard.layer, "question-widen")
  assert.ok(hard.reasons.includes("advisory-d=h"), JSON.stringify(hard.reasons))
  // hard + sub-tau question
  assert.equal(routeOf("ещё тебе вопрос — я изучал, что на текущем развитии ИИ харнесс ограничивает модели?", { k: "q", d: "h", rw: 0, c: 0.72 }).route, core.RESPONSE)
  // rw=1 question (answer needs state/facts): Response answers from the chat or hands over
  const rw = routeOf("Как дела? Что уже сделано по задаче?", { k: "q", d: "e", rw: 1, c: 0.8 })
  assert.equal(rw.route, core.RESPONSE)
  assert.ok(rw.reasons.includes("advisory-model-rw"), JSON.stringify(rw.reasons))
  // sub-tau heuristic veto no longer blocks a question at c between tau and softTau
  const mid = routeOf("расскажи про репозиторий, что это такое?", { k: "q", d: "e", rw: 0, c: 0.85 }, { cfg: { weakRead: false } })
  assert.equal(mid.route, core.RESPONSE)
  assert.equal(mid.layer, "question-widen")
  // clean questions keep the plain model layer (no widening was needed)
  assert.equal(routeOf("почему небо синее?", { k: "q", d: "e", rw: 0, c: 0.95 }).layer, "model")
})

test("non-questions and safety signals still go Depth", () => {
  // task / proposal / unclear stay deep, also at low confidence
  assert.equal(routeOf("сделай отчёт по тестам", { k: "t", d: "e", rw: 1, c: 0.9 }).route, core.HARNESS)
  assert.equal(routeOf("что если удалить файл x.py?", { k: "p", d: "e", rw: 1, c: 0.9 }).route, core.HARNESS)
  assert.equal(routeOf("по подписи перепроверь, как работает плагин", { k: "u", d: "h", rw: 1, c: 0.35 }).route, core.HARNESS)
  assert.equal(routeOf("почему небо синее?", { k: "t", d: "e", rw: 0, c: 0.5 }).route, core.HARNESS)
  // a work verb in order position wins over a question stub
  assert.equal(routeOf("почини баг в репозитории", { k: "q", d: "e", rw: 0, c: 0.95 }).route, core.HARNESS)
  assert.equal(routeOf("запусти луп", { k: "q", d: "e", rw: 0, c: 0.95 }).route, core.HARNESS)
  // hard rules unchanged
  assert.equal(routeOf("/loop status", { k: "q", d: "e", rw: 0, c: 0.99 }).route, core.HARNESS)
  assert.equal(routeOf("Loop watchdog: что с лупом?", { k: "q", d: "e", rw: 0, c: 0.99 }).route, core.HARNESS)
  assert.equal(routeOf("<background-result>x</background-result>", { k: "q", d: "e", rw: 0, c: 0.99 }).route, core.HARNESS)
  // attachment: the weak turn cannot see it
  assert.equal(routeOf("почему небо синее?", { k: "q", d: "e", rw: 0, c: 0.95 }, { files: [{}] }).route, core.HARNESS)
  // liveness check verb at low confidence keeps the actHard block on the hop (unchanged)
  const live = routeOf("ок, сработало. проверим что работает отклик -- ты работаешь?", { k: "q", d: "e", rw: 0, c: 0.5 })
  assert.equal(live.route, core.HARNESS)
  assert.ok(live.reasons.includes("low-confidence"), JSON.stringify(live.reasons))
})

test("no verdict: a loop-word QUESTION defaults direct, a bare loop command stays deep", () => {
  assert.equal(routeOf("что с лупом?", null, { fail: "timeout" }).route, core.RESPONSE)
  assert.equal(routeOf("запусти луп", null, { fail: "timeout" }).route, core.HARNESS)
  assert.equal(routeOf("дальше", null, { fail: "error", cfg: { weakRead: true, loopActive: true } }).route, core.HARNESS)
})

test("classifier prompt: loop/harness QUESTIONS are q, steering is c", () => {
  for (const read of [true, false]) {
    const p = core.attentionPrompt("что с лупом?", { weakRead: read, loopActive: true })
    assert.match(p, /control COMMAND/, p.slice(0, 120))
    assert.match(p, /A QUESTION about the loop/, p.slice(0, 120))
    assert.match(p, /is q, not c/, p.slice(0, 120))
    assert.match(p, /steering command inside a question[^.]*still c/, p.slice(0, 120))
  }
})

test("Response prompts: loop questions answered from the chat or handed over, loop/ never read", () => {
  for (const p of [core.RESPONSE_PROMPT, core.RESPONSE_PROMPT_READ, core.RESPONSE_TAIL("Отклик · X"), core.RESPONSE_TAIL("Отклик · X", { read: true })]) {
    assert.match(p, /never read `?loop\//, p.slice(0, 120))
    assert.match(p, /not in (this|the) chat|not already in (this|the) chat|lacks the facts|facts are not in/i, p.slice(0, 120))
    assert.doesNotMatch(p, /a question as much as a command — you pass on/i)
  }
})

test("withdrawal thresholds for the widened share mirror the nov-direct ones", () => {
  assert.deepEqual({ ...core.WIDEN_WITHDRAW }, { windowDays: 7, minMsgs: 20, hopShareMax: 0.3, complaintShareMax: 0.1 })
  assert.equal(core.widenWithdrawal({ applied: 19, hops: 19, complaints: 19 }).withdraw, false)
  assert.equal(core.widenWithdrawal({ applied: 20, hops: 7, complaints: 0 }).withdraw, true)
  assert.equal(core.widenWithdrawal({ applied: 20, hops: 7, complaints: 0 }).cause, "hop-share")
  assert.equal(core.widenWithdrawal({ applied: 100, hops: 10, complaints: 11 }).withdraw, true)
  assert.equal(core.widenWithdrawal({ applied: 100, hops: 10, complaints: 11 }).cause, "complaint-share")
})

test("15-row sanity: questions → Response, actions/steering/non-questions → Depth", () => {
  const V = s => core.parseVerdict(s)
  const rows = [
    ["привет", null, {}, core.RESPONSE],
    ["почему небо синее?", V("k=q d=e rw=0 c=0.95"), {}, core.RESPONSE],
    ["что с лупом?", V("k=q d=e rw=0 c=0.9"), {}, core.RESPONSE],
    ["что с лупом?", V("k=c d=e rw=1 c=0.85"), {}, core.RESPONSE], // control-question under legacy c label (new)
    ["почему отклонили гипотезу?", V("k=q d=h rw=0 c=0.85"), {}, core.RESPONSE], // hard question (new)
    ["Как дела? Что уже сделано?", V("k=q d=e rw=1 c=0.8"), {}, core.RESPONSE], // needs-facts question (new)
    ["запусти луп", V("k=c d=e rw=1 c=0.9"), {}, core.HARNESS], // steer command
    ["почини баг", V("k=q d=e rw=0 c=0.95"), {}, core.HARNESS], // work verb in order position
    ["запусти тесты и почини падение", V("k=t d=e rw=1 c=0.9"), {}, core.HARNESS], // task
    ["что если удалить файл x.py?", V("k=p d=e rw=1 c=0.9"), {}, core.HARNESS], // proposal
    ["/loop status", V("k=q d=e rw=0 c=0.99"), {}, core.HARNESS], // /cmd
    ["Loop watchdog: сборка упала?", V("k=q d=e rw=0 c=0.99"), {}, core.HARNESS], // watchdog
    ["по подписи перепроверь плагин", V("k=u d=h rw=1 c=0.35"), {}, core.HARNESS], // unclear
    ["что в файле README?", null, { fail: "timeout" }, core.RESPONSE], // no-verdict question
    ["что с лупом?", null, { fail: "timeout" }, core.RESPONSE], // no-verdict loop question (new)
  ]
  assert.equal(rows.length, 15)
  for (const [text, verdict, opt, want] of rows) {
    const got = core.routeText(text, verdict, { cfg: { weakRead: true }, ...opt }).route
    assert.equal(got, want, `${text} (verdict=${JSON.stringify(verdict)})`)
  }
})
