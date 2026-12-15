import { test } from "node:test"
import assert from "node:assert/strict"

// No-verdict default-direct (2026-12-13, human-approved): when the classifier gives no verdict
// (session busy, timeout, error, parse — the retry chain already spent its fallbacks), the message
// routes direct (Response) by default instead of the old hard path to Depth; the read-only weak turn
// hands over with [[deeper]] when it cannot answer (first message carried by the existing hop).
// Still HARD/deep: watchdog, /cmd (mention), <background-result>, control intent (loop word /
// loop-active bare command), a work verb in order position (actHard), attachments, follow-ups, and
// every other hardRule — including the ones `busy` masks by rule order. A paused/unavailable Response
// row (no weak candidate) stays deep via plan's no-weak-route. Like the other gate tests this imports
// the live pure core by absolute path; verdicts are hand-stubbed. Every nov-direct test below failed
// on the pre-novdirect core (gate-softroute test (1) keeps the old low-risk expectations for the
// cases that did not change: attach/followup/actHard stay deep).
const core = await import(new URL("../plugins/gate-core.mjs", import.meta.url).href)

const routeOf = (text, verdict, opt = {}) => core.routeText(text, verdict, opt)

test("no-verdict defaults direct: busy, timeout, error, parse each route direct (layer nov-default-direct)", () => {
  // busy: session busy, classifier not called / no verdict — the old hard path to deep is replaced
  const busy = core.routeText("что такое mutex?", null, { env: { busy: true } })
  assert.equal(busy.route, core.RESPONSE)
  assert.equal(busy.layer, "nov-default-direct")
  assert.ok(busy.reasons.includes("busy"), JSON.stringify(busy.reasons))
  assert.ok(busy.reasons.includes("nov-default-direct"))
  // timeout / error / parse on an idle session
  for (const fail of ["timeout", "error", "parse"]) {
    const r = routeOf("почему небо синее?", null, { fail, cfg: { weakRead: true } })
    assert.equal(r.route, core.RESPONSE, fail)
    assert.equal(r.layer, "nov-default-direct", fail)
    assert.ok(r.reasons.includes(fail), fail)
  }
  // the default is not limited to short/low-risk texts any more: project, path and long (>=120 chars,
  // under maxChars) questions without a verdict also go direct — the weak turn is read-only and hops
  assert.equal(routeOf("что в файле README?", null, { fail: "timeout", cfg: { weakRead: true } }).route, core.RESPONSE)
  assert.equal(routeOf("расскажи про репозиторий, что это?", null, { fail: "error", cfg: { weakRead: true } }).route, core.RESPONSE)
  assert.equal(routeOf("почему небо синее? ".repeat(30), null, { fail: "timeout", cfg: { weakRead: true } }).route, core.RESPONSE)
  // busy + a real verdict uses the verdict path (not nov): sure question direct, task deep
  assert.equal(routeOf("почему небо синее?", { k: "q", d: "e", rw: 0, c: 0.95 }, { env: { busy: true } }).route, core.RESPONSE)
  assert.equal(routeOf("почему небо синее?", { k: "q", d: "e", rw: 0, c: 0.95 }, { env: { busy: true } }).layer, "model")
  assert.equal(routeOf("почини баг в репозитории", { k: "t", d: "e", rw: 1, c: 0.9 }, { env: { busy: true } }).route, core.HARNESS)
})

test("hard rules stay deep without a verdict (watchdog, /cmd, background, masked-by-busy rules)", () => {
  const deep = [
    ["Loop watchdog: liveness ok?", core.HARNESS],       // watchdog hard rule
    ["/loop status", core.HARNESS],                       // /cmd mention hard rule
    ["<background-result>done", core.HARNESS],            // background-result hard rule
  ]
  for (const [text, want] of deep) {
    const r = routeOf(text, null, { fail: "timeout", cfg: { weakRead: true } })
    assert.equal(r.route, want, text)
    assert.equal(r.layer, "hard", text)
  }
  // busy masks the rules after it in hardRule order — they must still fire deep, not nov-direct
  const busyMention = routeOf("/loop status", null, { env: { busy: true } })
  assert.equal(busyMention.route, core.HARNESS)
  assert.equal(busyMention.source, "rule:mention")
  const busyLong = routeOf("fix the repo ".repeat(600), null, { env: { busy: true } })
  assert.equal(busyLong.route, core.HARNESS)
  assert.equal(busyLong.source, "rule:too-long")
  const busyWatchdog = routeOf("Loop watchdog: x", null, { env: { busy: true } })
  assert.equal(busyWatchdog.route, core.HARNESS)
  assert.equal(busyWatchdog.source, "rule:loop-watchdog")
})

test("nov-direct blocks stay deep: actHard order verb, loop control, attach, followup", () => {
  // work verb in order position, no verdict: never weak (classifier busy/timeout/err alike)
  for (const fail of ["timeout", "error"]) {
    const w = routeOf("почини баг", null, { fail, cfg: { weakRead: true } })
    assert.equal(w.route, core.HARNESS, fail)
    assert.ok(w.d?.reasons?.includes("nov-blocked:act-hard") ?? w.reasons.includes("nov-blocked:act-hard"), JSON.stringify(w))
    assert.notEqual(w.layer, "nov-default-direct")
  }
  const busyWork = routeOf("удали файл x.py", null, { env: { busy: true } })
  assert.equal(busyWork.route, core.HARNESS)
  // control intent naming the loop, no verdict
  const loopMsg = routeOf("запусти луп", null, { fail: "timeout", cfg: { weakRead: true } })
  assert.equal(loopMsg.route, core.HARNESS)
  // bare loop-active command word (no question mark) with no verdict stays deep while a loop runs here
  const bare = routeOf("дальше", null, { fail: "error", cfg: { weakRead: true, loopActive: true } })
  assert.equal(bare.route, core.HARNESS)
  assert.ok(bare.reasons.includes("nov-blocked:loop-active"), JSON.stringify(bare.reasons))
  // the same bare word with no loop active is an ordinary message -> direct default
  assert.equal(routeOf("дальше", null, { fail: "error", cfg: { weakRead: true, loopActive: false } }).route, core.RESPONSE)
  // attachment: the weak turn cannot see it -> deep, as before
  assert.equal(routeOf("почему небо синее?", null, { fail: "error", files: [{}], cfg: { weakRead: true } }).route, core.HARNESS)
})

test("Response row unavailable/paused (no weak candidate) stays deep via plan; S10 busy guard unchanged", () => {
  // no unpaused weak candidate at all (row paused and no fallback left): reach -> null -> plan deep
  assert.equal(core.reach({ target: undefined, current: "p/a", home: "p/b" }), null)
  const noRow = core.plan({ mode: "enforce", route: core.RESPONSE, agent: "auto", busy: false, how: null })
  assert.equal(noRow.route, core.HARNESS)
  assert.equal(noRow.note, "no-weak-route")
  // S10: a busy session is still never moved down at admission — a busy nov-direct decision is
  // recorded (layer nov-default-direct, decided=direct in gate.ts) but applied deep while the
  // session runs; applying it needs a deferred-apply mechanism, deliberately not built here.
  const busyPlan = core.plan({ mode: "enforce", route: core.RESPONSE, agent: "auto", busy: true, how: "override" })
  assert.equal(busyPlan.route, core.HARNESS)
  assert.equal(busyPlan.note, "busy")
  // idle nov-direct with a reachable row applies to the weak route
  const idle = core.plan({ mode: "enforce", route: core.RESPONSE, agent: "auto", busy: false, how: "override", homeAgent: "auto" })
  assert.equal(idle.route, core.RESPONSE)
})

test("15-row sanity: no write/run order goes weak, questions/reads default direct", () => {
  const V = s => core.parseVerdict(s)
  const rows = [
    ["привет", null, {}, core.RESPONSE],
    ["почему небо синее?", V("k=q d=e rw=0 c=0.95"), {}, core.RESPONSE],
    ["почини баг", null, { fail: "timeout", cfg: { weakRead: true } }, core.HARNESS], // write verb: never weak
    ["запусти тесты и почини падение", null, { fail: "error", cfg: { weakRead: true } }, core.HARNESS], // run verb: never weak
    ["удали файл x.py", null, { env: { busy: true } }, core.HARNESS], // write verb under busy: never weak
    ["запусти луп", null, { fail: "timeout", cfg: { weakRead: true } }, core.HARNESS], // control: never weak
    ["/loop status", V("k=q d=e rw=0 c=0.99"), {}, core.HARNESS], // /cmd: never weak
    ["Loop watchdog: сборка упала?", null, { fail: "error", cfg: { weakRead: true } }, core.HARNESS], // watchdog: never weak
    ["<background-result>x</background-result>", null, { fail: "timeout", cfg: { weakRead: true } }, core.HARNESS], // background: never weak
    ["напиши план миграции базы", V("k=p d=h rw=1 c=0.6"), {}, core.HARNESS], // proposal verdict: deep by verdict
    ["что в файле README?", null, { fail: "timeout", cfg: { weakRead: true } }, core.RESPONSE], // nov path question: direct (new)
    ["расскажи про репозиторий, что это?", null, { fail: "error", cfg: { weakRead: true } }, core.RESPONSE], // nov project question: direct (new)
    ["почему небо синее? ".repeat(30), null, { fail: "timeout", cfg: { weakRead: true } }, core.RESPONSE], // nov long question: direct (new)
    ["что такое mutex?", null, { env: { busy: true } }, core.RESPONSE], // nov busy question: direct (new)
    ["почему небо синее?", null, { fail: "error", files: [{}], cfg: { weakRead: true } }, core.HARNESS], // attachment: deep, unchanged
  ]
  assert.equal(rows.length, 15)
  for (const [text, verdict, opt, want] of rows) {
    const got = core.routeText(text, verdict, opt).route
    assert.equal(got, want, `${text} (verdict=${JSON.stringify(verdict)})`)
  }
})
