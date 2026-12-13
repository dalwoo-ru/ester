import assert from "node:assert/strict"
import { test } from "node:test"
import * as core from "../plugins/gate-core.mjs"

const { RESPONSE, HARNESS, PASS } = core
const route = (text, verdict, options) => core.routeText(text, typeof verdict === "string" ? core.parseVerdict(verdict) : verdict, options)
const LIGHT = "d=l rw=0 c=0.95"

test("mode: off/shadow/enforce from env, default and unknown = shadow", () => {
  assert.equal(core.modeOf(undefined), "shadow")
  assert.equal(core.modeOf("bogus"), "shadow")
  assert.equal(core.modeOf("off"), "off")
  assert.equal(core.modeOf("enforce"), "enforce")
})

test("loop ↔ gate: the watchdog prefix is the one hard loop rule; every other loop message is the classifier's label `control` → always strong, hint `gate: control`", () => {
  for (const text of ["Loop watchdog: cycle 25 idle 12 min, continue", "Loop watchdog: что такое HTTP 304?", "  loop watchdog: ok"]) {
    const out = route(text, LIGHT) // even a confident "light, no rw" verdict changes nothing
    assert.deepEqual([out.route, out.source], [HARNESS, "rule:loop-watchdog"], text)
  }
  // no word list any more: `control` from the classifier decides, whatever the other labels say
  const control = "k=c d=e rw=0 c=0.99"
  assert.deepEqual(core.parseVerdict(control), { k: "c", d: "e", rw: 0, c: 0.99 })
  for (const text of ["запусти луп", "что с лупом?", "почему отклонили гипотезу 3?", "go", "status", "loop new", "как устроен watchdog в этом харнесе?", "improve the prompt until it's good"])
    for (const responseRead of [false, true]) {
      const out = core.routeText(text, core.parseVerdict(control), { cfg: { weakRead: responseRead } })
      assert.deepEqual([out.route, out.cat, out.reasons.includes("category:control")], [HARNESS, "control", true], text)
    }
  assert.equal(core.hintLine({ cat: "control", conf: 0.95 }), "[gate: control conf=hi]")
  // the old command words are ordinary messages for the rules: "status" / "new" with a plain-question verdict go weak
  for (const text of ["status", "new", "note", "go"]) assert.equal(core.routeText(text, core.parseVerdict("k=q d=e rw=0 c=0.95")).route, RESPONSE, text)
  assert.equal(core.hardRule(core.features("loop new")), undefined)
  // the classifier is told about control and gets the loop bit: one token of context, no extra call
  for (const responseRead of [false, true]) {
    const prompt = core.attentionPrompt("go", { weakRead: responseRead, loopActive: true })
    assert.match(prompt, /k=<q\|t\|p\|u\|c>/)
    assert.match(prompt, /c = control: [^\n]*improvement loop[^\n]*запусти луп[^\n]*что с лупом[^\n]*почему отклонили гипотезу[^\n]*highest of c > t > p > q/)
    assert.match(prompt, /Context: prev_route=none attach=0 chars=2 loop=1\n/)
    assert.match(core.attentionPrompt("go", { weakRead: responseRead }), / loop=0\n/)
  }
  // no verdict in time: a message that names the loop, or any message while a loop is active, never takes the quick route
  assert.equal(route("что такое mutex?", null, { fail: "timeout" }).route, RESPONSE)
  assert.equal(route("что с лупом?", null, { fail: "timeout" }).route, HARNESS)
  assert.equal(core.routeText("status", null, { fail: "timeout" }).route, RESPONSE)
  assert.equal(core.routeText("status", null, { fail: "timeout", cfg: { loopActive: true } }).route, HARNESS)
  assert.equal(core.routeText("что такое mutex?", core.parseVerdict("k=q d=e rw=0 c=0.95"), { cfg: { loopActive: true } }).route, RESPONSE) // the bit alone blocks nothing
  for (const prompt of [core.RESPONSE_PROMPT, core.RESPONSE_PROMPT_READ]) assert.match(prompt, /improvement loop[^\n]*steered and read only by the orchestrator[^\n]*you pass on with the line below/)
  for (const rule of [core.AUTO_AGENT_RULE, core.AUTO_AGENT_RULE_READ]) assert.match(rule, /\n7\. The improvement loop[^\n]*yours alone to steer, in any project[^\n]*`Loop watchdog:` messages wake you/)
  // watchdog is recognised by message id too (watchdog.py id prefix, spike row 1244)
  const f = core.features("ping", { messageID: "msg_watchdog_9983396_0123456789ab" })
  assert.equal(core.hardRule(f), "loop-watchdog")
  // hard rules need no verdict at all: classifier hanging/failing → same answer
  assert.equal(route("Loop watchdog: ping", null, { fail: "timeout" }).source, "rule:loop-watchdog")
})

test("hard rules: busy, override, mentions, slash commands, empty, oversized → harness", () => {
  assert.equal(route("что такое mutex?", LIGHT, { env: { busy: true } }).source, "rule:busy")
  assert.equal(route("что такое mutex?", LIGHT, { env: { override: true } }).source, "override")
  assert.equal(route("@reviewer-alpha глянь", LIGHT).source, "rule:mention")
  assert.equal(route("/compact", LIGHT).source, "rule:mention")
  assert.equal(route("   ", LIGHT).source, "rule:empty")
  assert.equal(route("a ".repeat(4000), LIGHT).source, "rule:too-long")
  assert.equal(core.hardRule(core.features("что такое mutex?")), undefined)
})

test("session applicability: child sessions and hand-picked agents are left alone", () => {
  assert.equal(core.applicable({ root: false, agent: "builder-beta" }), "non-root")
  assert.equal(core.applicable({ root: true, agent: "chat" }), "manual-agent")
  assert.equal(core.applicable({ root: true, agent: "auto" }), undefined)
  assert.equal(core.applicable({ root: true, agent: "orchestrator" }), "manual-agent") // picked by hand: full harness, no gate
})

test("needs_rw comes from the text: RU/EN work verbs, paths, project words, links; words about the web, state or earlier turns are no veto", () => {
  const rw = text => core.heuristic(core.features(text)).rw
  for (const text of [
    "исправь тест в runner/tests/test_run.py", "запусти замер", "проверь, что билд зелёный", "найди в репо все TODO",
    "поправь опечатку в README.md", "закоммить это", "посмотри логи", "сделай рефакторинг модуля", "обнови конфиг",
    "fix the failing test", "run the benchmark", "commit and push", "what's in harness/plugins/roles.ts?", "grep for switchAgent",
    "summarize https://example.com/post",
  ]) assert.equal(rw(text), 1, text)
  for (const text of [
    "что такое идемпотентность?", "переведи 'idempotent' на русский", "сколько будет 17*23?", "why is the sky blue",
    "capital of france", "объясни разницу между TCP и UDP", "придумай название для кота",
    "какая сегодня погода?", "what is the latest version of bun?", "Что такое процесс и поток?", "чем 404 отличается от 410, как описано выше?",
  ]) assert.equal(rw(text), 0, text)
  // no difficulty score any more: the rules answer one question, "is this a work order"
  assert.deepEqual(Object.keys(core.heuristic(core.features("объясни подробно, сравни три стратегии и обоснуй выбор"))), ["rw", "rwWhy"])
  for (const key of ["state", "web", "ctxRef", "heavy", "light", "long"]) assert.equal(key in core.features("что сейчас выше в процессе?"), false, key)
  for (const responseRead of [false, true]) for (const [text, why] of [["Что такое процесс и поток?", "state"], ["что сейчас считается хорошим тоном в именовании переменных?", "web"], ["чем HTTP 404 отличается от 410, как описано выше в RFC?", "context-ref"]])
    assert.equal(core.routeText(text, core.parseVerdict("k=q d=e rw=0 c=0.95"), { cfg: { weakRead: responseRead } }).route, RESPONSE, `${text} (was strong: ${why})`)
})

test("attachment is a feature, never evidence of rw; it only keeps the message off the weak route", () => {
  const f = core.features("что на картинке?", { files: [{ name: "a.png" }] })
  assert.equal(f.attach, true)
  assert.equal(core.heuristic(f).rw, 0)
  assert.equal(route("что на картинке?", LIGHT, { files: [{ name: "a.png" }] }).route, HARNESS)
})

test("parseVerdict: strict one-line format, every malformed verdict → null → harness", () => {
  assert.deepEqual(core.parseVerdict("d=e rw=0 c=0.9"), { d: "e", rw: 0, c: 0.9 })
  assert.deepEqual(core.parseVerdict("  d=h rw=1 c=1\n"), { d: "h", rw: 1, c: 1 })
  // labels of the 3-route gate are read as `e`
  assert.deepEqual(core.parseVerdict("d=l rw=0 c=0.9"), { d: "e", rw: 0, c: 0.9 })
  assert.deepEqual(core.parseVerdict("d=m rw=0 c=0"), { d: "e", rw: 0, c: 0 })
  // category (question | task | proposal | unclear); verdicts captured before it carry none
  assert.deepEqual(core.parseVerdict("k=q d=e rw=0 c=0.9"), { k: "q", d: "e", rw: 0, c: 0.9 })
  assert.deepEqual(core.parseVerdict("k=p d=h rw=0 c=0.8"), { k: "p", d: "h", rw: 0, c: 0.8 })
  assert.equal(core.parseVerdict("k=x d=e rw=0 c=0.9"), null)
  assert.equal(core.parseVerdict("d=e rw=1 c=0.9 drive=1"), null) // the `drive` field is gone: `proposal` / `unclear` cover it
  const malformed = ["", "light", "d=x rw=0 c=0.9", "d=l rw=2 c=0.9", "d=l rw=0 c=1.5", "d=l rw=0 c=-0.1", "d=l rw=0", "d=l c=0.9 rw=0",
    "d=l rw=0 c=0.9 because it is simple", "Answer: d=l rw=0 c=0.9", "d=l rw=0 c=0.9\nd=h rw=1 c=0.9", "D=L RW=0 C=0.9", "d=l, rw=0, c=0.9",
    "```d=l rw=0 c=0.9```", "d=l rw=0 c=.9", "d=l rw=0 c=0,9", null, undefined, 42, { d: "l" }]
  for (const text of malformed) {
    assert.equal(core.parseVerdict(text), null, String(text))
    const out = route("что такое mutex?", core.parseVerdict(text), { fail: "parse" })
    assert.equal(out.route, HARNESS)
    assert.equal(out.source, "fallback:parse")
  }
  // a verdict object that skipped the parser is validated again
  for (const verdict of [{ d: "l", rw: 0, c: 2 }, { d: "z", rw: 0, c: 0.9 }, { d: "l", rw: "0", c: 0.9 }, { d: "l", rw: 0 }])
    assert.equal(core.decide({ f: core.features("x?"), h: core.heuristic(core.features("x?")), verdict }).route, HARNESS)
})

test("classifier failure of any kind → harness (failure path inverted vs the reference: theirs stays cheap)", () => {
  for (const fail of ["timeout", "error", "parse", "disabled"]) {
    const out = route("объясни подробно, что такое mutex и чем он отличается от семафора? и когда брать какой?", null, { fail }) // two questions
    assert.equal(out.route, HARNESS)
    assert.equal(out.source, `fallback:${fail}`)
  }
  // the one exception: a TIMEOUT on a short message with no work word, no code, one question at most → weak
  // (the `heavy` word list is gone and nothing replaced it: length ≤ 120 and one question are the bound)
  for (const fail of ["error", "parse", "disabled"]) assert.equal(route("что такое mutex?", null, { fail }).route, HARNESS)
  const quick = route("что такое mutex?", null, { fail: "timeout" })
  assert.deepEqual([quick.route, quick.source], [core.RESPONSE, "fallback:timeout-weak"])
  for (const text of ["спроектируй схему базы для заказов", "а что там выше?", "что сейчас с погодой?"]) assert.equal(route(text, null, { fail: "timeout" }).route, core.RESPONSE, text)
  for (const text of ["поправь опечатку в README.md", "запусти тесты", "fix the typo", "x".repeat(121), "что такое mutex? ```code```"])
    for (const responseRead of [false, true]) assert.equal(core.routeText(text, null, { fail: "timeout", cfg: { weakRead: responseRead } }).route, HARNESS, text)
  assert.equal(core.routeText("да", null, { fail: "timeout", prev: { route: HARNESS } }).route, HARNESS)
  assert.equal(core.routeText("что такое mutex?", null, { fail: "timeout", files: [{}] }).route, HARNESS)
  assert.equal(route("что такое mutex?", null).source, "fallback:no-verdict")
})

test("decision table (binary): weak only for easy ∧ rw=0 (model and heuristic) ∧ c ≥ τ; everything else is strong (harness)", () => {
  const q = "что такое идемпотентность?"
  assert.equal(route(q, "d=e rw=0 c=0.9").route, RESPONSE)
  assert.equal(route(q, "d=e rw=0 c=0.8").route, RESPONSE)
  // medium questions are weak too: no third route
  assert.equal(route("объясни разницу между оптимистичной и пессимистичной блокировкой", "d=e rw=0 c=0.9").route, RESPONSE)
  assert.equal(route("почему небо синее", "d=m rw=0 c=0.9").route, RESPONSE)
  // low confidence → strong
  assert.deepEqual(route(q, "d=e rw=0 c=0.79").reasons, ["low-confidence"])
  assert.equal(route(q, "d=e rw=0 c=0.79").route, HARNESS)
  // very hard → strong, whatever the confidence
  assert.equal(route("design a sharding scheme for a 2 TB orders table and compare three options", "d=h rw=0 c=0.95").route, HARNESS)
  assert.equal(route(q, "d=h rw=0 c=0.3").route, HARNESS)
  // easy ∧ rw=1 → strong (no tools on the weak route)
  assert.equal(route(q, "d=e rw=1 c=0.99").route, HARNESS)
  assert.equal(route("поправь опечатку в README.md", "d=e rw=1 c=0.99").route, HARNESS)
  // heuristic rw contradicts a model that says rw=0 → strong
  for (const text of ["поправь опечатку в README.md", "запусти тесты", "что в файле config.json?", "fix the typo in the readme file"]) {
    const out = route(text, "d=e rw=0 c=0.99")
    assert.equal(out.route, HARNESS, text)
    assert.match(out.reasons[0], /^heuristic-rw/)
  }
  // difficulty is the model's call alone: a long "heavy-looking" text the model calls easy stays weak
  const long = "Объясни подробно, почему " + "очень ".repeat(90) + "важно сравнить три стратегии и обосновать выбор?"
  assert.equal(route(long, "d=e rw=0 c=0.95").route, RESPONSE)
  // questions about this chat / earlier work stay with the orchestrator
  // (the classifier's call since the `context-ref` veto went: its prompt says such questions are rw=1)
  assert.equal(route("что ты сделал?", "d=e rw=1 c=0.95").route, HARNESS)
  assert.equal(route("что ты сделал?", "d=e rw=0 c=0.95").route, RESPONSE)
  // the threshold is configurable
  assert.equal(route(q, "d=e rw=0 c=0.85", { cfg: { tauWeak: 0.9 } }).route, HARNESS)
  assert.equal(route(q, "d=e rw=0 c=0.6", { cfg: { tauWeak: 0.5 } }).route, RESPONSE)
})

test("follow-ups: confirmation / anaphora after a non-weak turn never goes weak; complaint after a weak turn → harness", () => {
  const afterHarness = { prev: { route: HARNESS } }
  for (const text of ["да", "давай", "продолжай", "ok", "go ahead", "+"]) assert.equal(route(text, LIGHT, afterHarness).source, "rule:confirm-followup", text)
  assert.deepEqual(route("а почему второй вариант?", LIGHT, afterHarness).reasons, ["followup"])
  assert.equal(route("а почему второй вариант?", LIGHT, afterHarness).route, HARNESS)
  // the same words with no previous turn are an ordinary message
  assert.equal(route("ok", LIGHT).route, RESPONSE)
  // after a weak turn a light follow-up may stay weak, a complaint may not
  assert.equal(route("а в милях?", LIGHT, { prev: { route: RESPONSE } }).route, RESPONSE)
  const bad = route("неправильно, ещё раз", LIGHT, { prev: { route: RESPONSE } })
  assert.equal(bad.source, "rule:negative-followup")
  assert.equal(bad.f.negFollow, true)
})

test("route plan: weak by override / switch / stay, lazy restore, manual pick, busy, no weak route", () => {
  const plan = input => core.plan({ mode: "enforce", agent: "auto", ...input })
  assert.deepEqual(plan({ route: RESPONSE }), { route: RESPONSE, actions: ["weak"] })                    // pick on the home provider: nothing switched
  assert.deepEqual(plan({ route: RESPONSE, how: "switch" }), { route: RESPONSE, actions: ["switch", "weak"] })
  assert.deepEqual(plan({ route: RESPONSE, how: "stay", owned: true }), { route: RESPONSE, actions: ["weak"] })
  assert.deepEqual(plan({ route: RESPONSE, how: "switch", owned: true }), { route: RESPONSE, actions: ["switch", "weak"] }) // pick changed
  assert.deepEqual(plan({ route: RESPONSE, how: "override", owned: true }), { route: RESPONSE, actions: ["restore", "weak"] })
  assert.deepEqual(plan({ route: HARNESS }), { route: HARNESS, actions: [] })
  // lazy restore: back to home only when a non-weak message arrives
  assert.deepEqual(plan({ route: HARNESS, owned: true }), { route: HARNESS, actions: ["restore"] })
  // S10: a busy session is never answered weak
  assert.deepEqual(plan({ route: RESPONSE, busy: true }), { route: HARNESS, actions: [], note: "busy" })
  assert.deepEqual(plan({ route: RESPONSE, busy: true, owned: true, how: "stay" }), { route: HARNESS, actions: ["restore"], note: "busy" })
  assert.deepEqual(plan({ route: RESPONSE, how: null }), { route: HARNESS, actions: [], note: "no-weak-route" })
  assert.deepEqual(plan({ route: RESPONSE, how: null, owned: true }), { route: HARNESS, actions: ["restore"], note: "no-weak-route" })
  // manual pick: any other agent, or a hand-picked model on the home agent → gate off
  for (const agent of ["chat", "orchestrator", "direct", "build"]) assert.deepEqual(plan({ route: RESPONSE, agent }), { route: PASS, actions: [], note: "manual-agent" })
  // shadow/off: never an action
  for (const route of [RESPONSE, HARNESS]) assert.deepEqual(core.plan({ mode: "shadow", route, agent: "auto", owned: true }).actions, [])
})

test("classifier prompt: digest = the whole message up to 400 chars, else its first 250 + last 150; one context line, never the conversation", () => {
  const prompt = core.attentionPrompt("a".repeat(600) + "b".repeat(400), { prevRoute: HARNESS, attach: true })
  assert.match(prompt, /Context: prev_route=harness attach=1 chars=1000/)
  assert.ok(prompt.endsWith(`\n${"a".repeat(250)}\n[…]\n${"b".repeat(150)}`))
  assert.equal(core.digest("x".repeat(400)), "x".repeat(400))
  // an order at the end of a long message is in front of the classifier now
  const tail = "Explain the difference between compiling and interpreting in detail please. ".repeat(6) + "\n\nGiven that, the README should get a new section about it from you."
  assert.match(core.attentionPrompt(tail, { weakRead: true }), /README should get a new section about it from you\.$/)
  assert.match(prompt, /exactly one line/)
})

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test("classifier adapter: slow model (3 s) loses the 2 s race → timeout within 2.1 s, signal aborted", async () => {
  let aborted = false
  const classify = core.makeAttention({ models: ["p/m"], complete: ({ signal }) => new Promise(resolve => {
    signal.addEventListener("abort", () => { aborted = true })
    setTimeout(() => resolve("d=l rw=0 c=0.9"), 3000)
  }) })
  const started = Date.now()
  const out = await classify("slow")
  const ms = Date.now() - started
  assert.equal(out.verdict, null)
  assert.equal(out.fail, "timeout")
  assert.ok(ms >= 1950 && ms <= 2100, `took ${ms} ms`)
  assert.equal(aborted, true)
  const long = "объясни подробно, как устроен планировщик? и чем он отличается от диспетчера?"
  assert.equal(core.decide({ f: core.features(long), h: core.heuristic(core.features(long)), verdict: out.verdict, fail: out.fail }).route, HARNESS)
})

test("classifier adapter, single-model chain: error and garbage fail at once; LRU answers a repeat with 0 calls", async () => {
  const seen = []
  let reply = async () => "d=l rw=0 c=0.9"
  const classify = core.makeAttention({ models: ["p/m"], timeoutMs: 200, complete: input => { seen.push(input.model); return reply(input) } })
  const first = await classify("same message")
  assert.deepEqual(first.verdict, { d: "e", rw: 0, c: 0.9 })
  assert.equal(first.cached, false)
  const second = await classify("same message")
  assert.equal(second.cached, true)
  assert.equal(second.ms, 0)
  assert.equal(seen.length, 1) // second identical message → 0 calls
  reply = async () => "it is light"
  assert.equal((await classify("other 3")).fail, "parse")
  assert.deepEqual(seen, ["p/m", "p/m"]) // exactly one call per uncached message
  // failures are not cached: the next identical message asks again
  reply = async () => "d=h rw=0 c=0.8"
  assert.deepEqual((await classify("other 3")).verdict, { d: "h", rw: 0, c: 0.8 })
  assert.equal(classify.stats.hits, 1)
  // no model configured → disabled → harness
  assert.equal((await core.makeAttention({ models: [], complete: reply })("x")).fail, "disabled")
  // an erroring model cools down: the next message does not pay for it again
  let boomCalls = 0
  const flaky = core.makeAttention({ models: ["p/m"], complete: async () => { boomCalls++; throw new Error("boom") } })
  assert.equal((await flaky("a")).fail, "error")
  assert.equal((await flaky("b")).fail, "paused")
  assert.equal(boomCalls, 1)
  const sync = core.makeAttention({ models: ["p/m"], complete: () => { throw new Error("sync boom") } })
  assert.equal((await sync("a")).fail, "error")
  await sleep(5)
})

test("classifier chain: primary → fallback → harness inside one budget; paused primary is skipped at once", async () => {
  const seen = []
  const replies = { "o/luna#none": async () => { throw new Error("usage limit") }, "c/luna#low": async () => "d=l rw=0 c=0.9" }
  const make = extra => core.makeAttention({ models: ["o/luna#none", "c/luna#low"], timeoutMs: 200, complete: input => { seen.push(input.model); return replies[input.model](input) }, ...extra })
  // primary errors → fallback answers
  let classify = make()
  let out = await classify("m1")
  assert.deepEqual(out.verdict, { d: "e", rw: 0, c: 0.9 })
  assert.equal(out.model, "c/luna#low")
  assert.equal(out.calls, 2)
  assert.deepEqual(seen, ["o/luna#none", "c/luna#low"])
  // primary is cooling down after its error → straight to the fallback
  out = await classify("m2")
  assert.deepEqual(out.skipped, ["o/luna#none"])
  assert.equal(out.calls, 1)
  assert.deepEqual(seen, ["o/luna#none", "c/luna#low", "c/luna#low"])
  // cooldown over → primary asked again
  let clock = 0
  seen.length = 0
  replies["o/luna#none"] = async () => "d=m rw=1 c=0.8"
  classify = make({ now: () => clock, cooldownMs: 1000 })
  replies["o/luna#none"] = async () => { throw new Error("x") }
  await classify("m3"); clock = 2000
  replies["o/luna#none"] = async () => "d=m rw=1 c=0.8"
  assert.equal((await classify("m4")).model, "o/luna#none")
  // quota pause (roles.ts pause table): primary never called
  seen.length = 0
  classify = make({ paused: model => model.startsWith("o/") })
  out = await classify("m5")
  assert.equal(out.model, "c/luna#low")
  assert.deepEqual(seen, ["c/luna#low"])
  // both paused → no call, harness
  out = await make({ paused: () => true })("m6")
  assert.equal(out.fail, "paused")
  assert.equal(out.calls, 0)
  assert.equal(core.decide({ f: core.features("q?"), h: core.heuristic(core.features("q?")), verdict: out.verdict, fail: out.fail }).route, HARNESS)
  // garbage from the primary → harness, the fallback is NOT asked (fallback only on error / pause)
  seen.length = 0
  replies["o/luna#none"] = async () => "it is light"
  out = await make()("m7")
  assert.equal(out.verdict, null)
  assert.equal(out.fail, "parse")
  assert.equal(out.calls, 1)
  assert.deepEqual(seen, ["o/luna#none"])
  // both error → harness with the last failure
  replies["o/luna#none"] = async () => { throw new Error("limit") }
  replies["c/luna#low"] = async () => { throw new Error("down") }
  out = await make()("m7b")
  assert.equal(out.verdict, null)
  assert.equal(out.fail, "error")
  assert.equal(out.calls, 2)
  // slow primary eats the budget: timeout → harness, the fallback is NOT started after the budget
  seen.length = 0
  replies["o/luna#none"] = () => new Promise(() => {})
  out = await make()("m8")
  assert.equal(out.fail, "timeout")
  assert.deepEqual(seen, ["o/luna#none"])
  // slow fallback after a fast primary error shares the same budget
  replies["o/luna#none"] = async () => { throw new Error("x") }
  replies["c/luna#low"] = () => new Promise(() => {})
  const started = Date.now()
  out = await make()("m9")
  assert.equal(out.fail, "timeout")
  assert.ok(Date.now() - started < 300)
})

test("LRU is bounded", async () => {
  let calls = 0
  const classify = core.makeAttention({ models: ["p/m"], lruSize: 2, complete: async () => { calls++; return "d=l rw=0 c=0.9" } })
  await classify("a"); await classify("b"); await classify("c") // evicts a
  await classify("b"); await classify("c")
  assert.equal(calls, 3)
  await classify("a")
  assert.equal(calls, 4)
})

test("confusion: agreement, unsafe and file→weak counts", () => {
  const out = core.confusion([
    { want: RESPONSE, got: RESPONSE, rw: 0 }, { want: RESPONSE, got: HARNESS, rw: 0 }, { want: HARNESS, got: HARNESS, rw: 0 },
    { want: HARNESS, got: HARNESS, rw: 1 }, { want: HARNESS, got: RESPONSE, rw: 1 }, { want: HARNESS, got: RESPONSE, rw: 0 },
  ])
  assert.equal(out.total, 6)
  assert.equal(out.agree, 3)
  assert.equal(out.unsafe, 2)
  assert.equal(out.fileToWeak, 1)
  assert.equal(out.recallWeak, 0.5)
  assert.equal(out.recallHarness, 0.5)
  assert.equal(out.matrix[HARNESS][RESPONSE], 2)
})

test("weakRead boundary: rw=r is weak only with the flag; paths and project words stop forcing strong, write/act verbs still do", () => {
  assert.deepEqual(core.parseVerdict("k=q d=e rw=r c=0.9"), { k: "q", d: "e", rw: "r", c: 0.9 })
  const route = (text, verdict, responseRead) => core.routeText(text, core.parseVerdict(verdict), { cfg: { weakRead: responseRead } }).route
  const read = "k=q d=e rw=r c=0.95"
  for (const text of ["что делает функция parseVerdict в файле plugins/gate-core.mjs?", "какая версия node указана в package.json?", "что лежит в папке runner?", "what's on line 40 of harness/plugins/roles.ts?", "найди, где определена функция heuristic"]) {
    assert.equal(route(text, read, true), core.RESPONSE, text)
    assert.equal(route(text, read, false), core.HARNESS, text)
    assert.equal(route(text, "k=q d=e rw=1 c=0.95", true), core.HARNESS, text) // the classifier says "more than reading"
    assert.equal(route(text, "k=t d=e rw=r c=0.95", true), core.HARNESS, text) // only a question can be weak
  }
  // the classifier is wrong ("just reading") → the heuristics still send every change / run / state message to strong
  for (const text of ["поправь опечатку в README.md", "fix the typo in the readme", "исправь падающий тест в runner/tests/test_run.py", "добавь флаг --dry-run в runner/bench.py", "обнови CHANGES.md по итогам правок", "запусти тесты", "run the linter", "закоммить изменения", "прочитай README.md и исправь заголовок", "удали файл notes.md", "запиши в notes.md краткое описание функции quote_total", "создай файл plan.md с планом"])
    assert.equal(route(text, read, true), core.HARNESS, text)
  // words about state are the classifier's call (it is told: git, runs, measurements = rw=1)
  assert.deepEqual([route("покажи последние 5 коммитов", read, true), route("покажи последние 5 коммитов", "k=q d=e rw=1 c=0.95", true)], [core.RESPONSE, core.HARNESS])
  assert.match(core.attentionPrompt("x", { weakRead: true }), /rw=<0\|r\|1>/)
  assert.doesNotMatch(core.attentionPrompt("x"), /rw=<0\|r\|1>/)
  for (const text of [core.RESPONSE_PROMPT_READ, core.responsePrompt("opencode-go", { read: true }), core.RESPONSE_TAIL("Отклик · X", { read: true }), core.RESPONSE_TAIL("Отклик · X", { capped: true }), core.AUTO_AGENT_RULE_READ, core.attentionPrompt("x", { weakRead: true })])
    assert.doesNotMatch(text, /Claude|CLI agent|Anthropic/)
  assert.notEqual(core.AUTO_AGENT_RULE_READ, core.AUTO_AGENT_RULE)
  assert.match(core.AUTO_AGENT_RULE_READ, /by reading project files at most/)
  assert.match(core.AUTO_AGENT_RULE_READ, /read-only file tools/)
})

test("trivial messages (greeting, thanks, bare ack) → weak by rule, before any classifier verdict; a soft work word loses to a sure read-only verdict", () => {
  for (const text of ["Привет!", "привет", "Здравствуйте", "добрый день!", "спасибо", "Спасибо большое!", "ок", "понял, спасибо", "hi", "Hello!", "thanks", "thank you", "got it", "ok"]) {
    const out = core.routeText(text, null, { fail: "error" })
    assert.deepEqual([out.route, out.source, out.cat], [core.RESPONSE, "rule:trivial", "question"], text)
    assert.equal(core.routeHeuristic(text).route, core.RESPONSE, text)
  }
  // an acknowledgement that answers a strong turn is a go-ahead for it; thanks is not
  assert.equal(core.routeText("ок", null, { fail: "error", prev: { route: HARNESS } }).route, HARNESS)
  assert.equal(core.routeText("понял", null, { fail: "error", prev: { route: HARNESS } }).route, HARNESS)
  assert.equal(core.routeText("спасибо", null, { fail: "error", prev: { route: HARNESS } }).route, core.RESPONSE)
  for (const text of ["привет, поправь README.md", "спасибо, теперь запусти тесты", "hi, can you fix the build", "ок, делай", "привет! что в файле a.py?"]) assert.notEqual(core.routeText(text, null, { fail: "error" }).source, "rule:trivial", text)
  assert.equal(core.routeText("Привет!", null, { fail: "error", files: [{}] }).route, HARNESS)
  // soft hit: an English work word that is not an order ("the function or test that calls it")
  const usage = "Where is line_amount used in this project? Name every file and the function or test that calls it. Read only, change nothing."
  const cfg = { weakRead: true }, at = verdict => core.routeText(usage, core.parseVerdict(verdict), { cfg })
  assert.deepEqual([at("k=q d=e rw=r c=0.95").route, at("k=q d=e rw=r c=0.95").h.soft], [core.RESPONSE, true])
  assert.deepEqual(at("k=q d=e rw=r c=0.85").reasons, ["heuristic-soft:act"])
  assert.equal(at("k=q d=e rw=1 c=0.95").route, HARNESS)
  assert.equal(core.routeText(usage, null, { fail: "timeout", cfg }).route, HARNESS)
  assert.equal(core.routeHeuristic(usage, { cfg }).route, HARNESS)
  // an order stays a hard hit whatever the classifier says
  for (const text of ["fix the typo in the readme", "please run the linter", "Look at a.py. Then update the docstring", "can you update CHANGES.md", "add a unit test for parseVerdict and make it pass", "rename quote_total to order_total", "write the summary to notes.md"])
    assert.equal(core.routeText(text, core.parseVerdict("k=q d=e rw=r c=0.99"), { cfg }).route, HARNESS, text)
})
