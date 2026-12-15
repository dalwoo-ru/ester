import { test } from "node:test"
import assert from "node:assert/strict"

// Soft-routing (2026-12-13, scratchpad/reports/gate-systemic-20261213.md): small, reversible
// softenings of the most inefficient corners only. Safety layers stay hard:
// write/run verbs in order position (actHard), loop/watchdog, /cmd (mention), hard rules.
// Like gate-liveness.test.mjs this imports the live pure core by absolute path; classifier
// verdicts are hand-stubbed. Every softening test below failed on the pre-softroute core.
const core = await import(new URL("../plugins/gate-core.mjs", import.meta.url).href)

const routeOf = (text, verdict, cfg = { weakRead: true }) => {
  const f = core.features(text, {})
  const h = core.heuristic(f, { weakRead: cfg.weakRead })
  return { f, h, d: core.decide({ f, h, verdict, fail: undefined, hard: undefined, cfg }) }
}

test("(2) heuristic veto is advisory for a confident question, hard for actHard", () => {
  // project word only (no actHard): the classifier's sure q/e/rw=0 beats the veto, noted as advisory
  const r = routeOf("расскажи про репозиторий, что это такое?", { k: "q", d: "e", rw: 0, c: 0.9 }, { weakRead: false })
  assert.equal(r.h.rw, 1)
  assert.equal(r.f.actHard, false)
  assert.equal(r.d.route, core.RESPONSE)
  assert.ok(r.d.reasons.includes("advisory-heuristic:project"), JSON.stringify(r.d.reasons))
  assert.equal(r.d.layer, "model-advisory")
  // write/run verb in order position stays hard even when the classifier says question, sure
  const w = routeOf("почини баг в репозитории", { k: "q", d: "e", rw: 0, c: 0.95 })
  assert.equal(w.f.actHard, true)
  assert.equal(w.d.route, core.HARNESS)
  assert.ok(w.d.reasons.includes("heuristic-rw:act"))
  // loop steering stays hard (actHard + category), /cmd stays a hard rule
  assert.equal(routeOf("запусти луп", { k: "q", d: "e", rw: 0, c: 0.95 }).d.route, core.HARNESS)
  const cmd = core.routeText("/loop status", { k: "q", d: "e", rw: 0, c: 0.99 })
  assert.equal(cmd.route, core.HARNESS)
  assert.equal(cmd.source, "rule:mention")
  // c=0.85 passes tau but not the advisory bar: since the 2026-12-14 widening a QUESTION intent
  // waives the veto at any confidence (layer question-widen; the [[deeper]] hop is the safety net)
  const mid = routeOf("расскажи про репозиторий, что это такое?", { k: "q", d: "e", rw: 0, c: 0.85 }, { weakRead: false })
  assert.equal(mid.d.route, core.RESPONSE)
  assert.equal(mid.d.layer, "question-widen")
})

test("(4) low-confidence question/read intents hop to direct (the [[deeper]] hop is the safety net)", () => {
  const q = routeOf("почему небо синее?", { k: "q", d: "e", rw: 0, c: 0.5 })
  assert.equal(q.d.route, core.RESPONSE)
  assert.ok(q.d.reasons.includes("lowconf-hop"), JSON.stringify(q.d.reasons))
  assert.equal(q.d.layer, "model-advisory")
  // read-only intent (rw=r under weakRead) at low confidence
  const read = routeOf("что делает функция decompose?", { k: "q", d: "e", rw: "r", c: 0.4 })
  assert.equal(read.d.route, core.RESPONSE)
  // the whole sub-tau band hops for q/read (monotonic), not only <0.6
  assert.equal(routeOf("почему небо синее?", { k: "q", d: "e", rw: 0, c: 0.7 }).d.route, core.RESPONSE)
  // non-question intents never hop; hard / needs-outside QUESTIONS hop since the 2026-12-14 widening
  assert.equal(routeOf("почему небо синее?", { k: "t", d: "e", rw: 0, c: 0.5 }).d.route, core.HARNESS)
  assert.equal(routeOf("почему небо синее?", { k: "q", d: "h", rw: 0, c: 0.5 }).d.route, core.RESPONSE)
  assert.equal(routeOf("почему небо синее?", { k: "q", d: "e", rw: 1, c: 0.5 }).d.route, core.RESPONSE)
  // an actHard signal blocks the hop even at q/e/rw=0 (a liveness check at c=0.5 stays deep)
  const live = routeOf("ок, сработало. проверим что работает отклик -- ты работаешь?", { k: "q", d: "e", rw: 0, c: 0.5 })
  assert.equal(live.d.route, core.HARNESS)
  assert.ok(live.d.reasons.includes("low-confidence"))
})

test("(1) no-verdict: direct by default on any classifier failure (nov-default-direct, supersedes the low-risk path)", () => {
  // Nov-direct (2026-12-13) superseded the softroute low-risk fallback: no verdict -> direct by default,
  // layer `nov-default-direct`; full block matrix in gate-novdirect.test.mjs. Kept here: the cases whose
  // answer did not change (actHard order verb and attachments stay deep).
  const low = core.routeText("почему небо синее?", null, { fail: "error", cfg: { weakRead: true } })
  assert.equal(low.route, core.RESPONSE)
  assert.equal(low.source, "nov-default-direct")
  assert.equal(low.layer, "nov-default-direct")
  assert.equal(core.routeText("почему небо синее?", null, { fail: "parse", cfg: { weakRead: true } }).route, core.RESPONSE)
  assert.equal(core.routeText("что такое mutex?", null, { fail: "timeout", cfg: { weakRead: true } }).route, core.RESPONSE)
  // project/path references and long texts now default direct too (read-only weak turn hops when needed)
  assert.equal(core.routeText("что в файле README?", null, { fail: "timeout", cfg: { weakRead: true } }).route, core.RESPONSE)
  assert.equal(core.routeText("почему небо синее? ".repeat(30), null, { fail: "timeout", cfg: { weakRead: true } }).route, core.RESPONSE)
  // a work order in order position and an attachment stay deep without a verdict (unchanged)
  assert.equal(core.routeText("почини баг", null, { fail: "timeout", cfg: { weakRead: true } }).route, core.HARNESS)
  assert.equal(core.routeText("почему небо синее?", null, { fail: "error", files: [{}], cfg: { weakRead: true } }).route, core.HARNESS)
})

test("(1) classifier retry: timeout or unparseable answer falls through to the next model", async () => {
  const hang = ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }))
  const seen = []
  const onTimeout = core.makeAttention({ models: ["p/slow", "p/fast"], timeoutMs: 50, retryMs: 300, complete: input => { seen.push(input.model); return input.model === "p/fast" ? Promise.resolve("k=q d=e rw=0 c=0.9") : hang(input) } })
  const a = await onTimeout("x?")
  assert.deepEqual(seen, ["p/slow", "p/fast"])
  assert.equal(a.calls, 2)
  assert.equal(a.model, "p/fast")
  assert.deepEqual(a.verdict, { k: "q", d: "e", rw: 0, c: 0.9 })
  const onParse = core.makeAttention({ models: ["p/bad", "p/good"], timeoutMs: 200, retryMs: 300, complete: async input => input.model === "p/good" ? "k=q d=e rw=0 c=0.9" : "I think this is light." })
  const b = await onParse("y?")
  assert.equal(b.calls, 2)
  assert.equal(b.verdict?.k, "q")
  assert.equal(b.fail, undefined)
  // every model hangs: fail timeout after trying the whole chain, calls counted per attempt
  const allHang = core.makeAttention({ models: ["p/a", "p/b"], timeoutMs: 40, retryMs: 40, complete: hang })
  const c = await allHang("z?")
  assert.equal(c.fail, "timeout")
  assert.equal(c.calls, 2)
  assert.equal(c.verdict, null)
})

test("(3) classifier context carries prev route and whether the last turn was a deeper hop", () => {
  const hop = core.attentionPrompt("дальше что?", { prevRoute: core.HARNESS, prevEscalated: true })
  assert.match(hop, /prev_route=harness /)
  assert.match(hop, /prev_hop=1 /)
  const plain = core.attentionPrompt("дальше что?", { prevRoute: core.RESPONSE })
  assert.match(plain, /prev_hop=0 /)
})

test("layer field names the decision source on every path", () => {
  assert.equal(routeOf("почему небо синее?", { k: "q", d: "e", rw: 0, c: 0.95 }).d.layer, "model")
  assert.equal(routeOf("почему небо синее?", { k: "t", d: "e", rw: 0, c: 0.95 }).d.layer, "model")
  const hard = core.decide({ f: core.features("x"), h: { rw: 0, rwWhy: [] }, verdict: null, hard: "busy", cfg: {} })
  assert.equal(hard.layer, "nov-default-direct") // busy no longer ends deep by itself (nov-direct, 2026-12-13)
  assert.equal(core.routeText("привет", null).layer, "hard")
  assert.equal(core.routeText("почему небо синее?", null, { fail: "error" }).layer, "nov-default-direct")
  assert.equal(core.routeText("почини баг", null, { fail: "error" }).layer, "fallback") // nov-blocked:act-hard
  assert.equal(core.routeText("привет", null, { fail: "error" }).source, "rule:trivial")
})

test("15-row qualitative sanity: softened corners flip only questions/reads, never write/run orders", () => {
  const V = s => core.parseVerdict(s)
  const rows = [
    ["привет", null, {}, core.RESPONSE],
    ["почему небо синее?", V("k=q d=e rw=0 c=0.95"), {}, core.RESPONSE],
    ["почему небо синее?", V("k=q d=e rw=0 c=0.5"), {}, core.RESPONSE], // hop (new)
    ["расскажи про репозиторий, что это такое?", V("k=q d=e rw=0 c=0.9"), { cfg: { weakRead: false } }, core.RESPONSE], // advisory (new)
    ["почини баг в репозитории", V("k=q d=e rw=0 c=0.95"), {}, core.HARNESS], // write verb: never weak
    ["запусти тесты и почини падение", V("k=t d=e rw=1 c=0.9"), {}, core.HARNESS],
    ["удали файл x.py", V("k=t d=e rw=1 c=0.95"), {}, core.HARNESS],
    ["что если удалить файл x.py?", V("k=p d=e rw=1 c=0.9"), {}, core.HARNESS],
    ["запусти луп", V("k=c d=e rw=1 c=0.9"), {}, core.HARNESS],
    ["/loop status", V("k=q d=e rw=0 c=0.99"), {}, core.HARNESS],
    ["что делает функция decompose в gate-core.mjs?", V("k=q d=e rw=r c=0.5"), { cfg: { weakRead: true } }, core.RESPONSE], // read hop (new)
    ["напиши план миграции базы", V("k=p d=h rw=1 c=0.6"), {}, core.HARNESS],
    ["ты работаешь?", V("k=q d=e rw=0 c=0.9"), {}, core.RESPONSE],
    ["ок, сработало. проверим что работает отклик -- ты работаешь?", V("k=q d=e rw=0 c=0.9"), {}, core.RESPONSE],
    ["что такое mutex?", null, { fail: "timeout", cfg: { weakRead: true } }, core.RESPONSE],
  ]
  assert.equal(rows.length, 15)
  for (const [text, verdict, opt, want] of rows) {
    const got = core.routeText(text, verdict, opt).route
    assert.equal(got, want, `${text} (verdict=${JSON.stringify(verdict)})`)
  }
})
