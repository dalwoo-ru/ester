import assert from "node:assert/strict"
import { test } from "node:test"

// Response (quick-answer) web lookup rule: TinyFish search/fetch only through the ctx_execute shell
// sandbox (raw pages never enter context; full material goes to scratchpad/reports/web-<slug>-<date>.md),
// caps 3 searches + 3 fetches per turn, privacy/no secrets, and the fixed chat reply shape:
// (a) Response's own opinion/take, labelled and <=8 lines, (b) short sourced facts; links/URLs never
// in the chat body, only inside the report file whose path is named in chat.
const core = await import(new URL("../plugins/gate-core.mjs", import.meta.url))

test("Response web prompt pins ctx_execute-only TinyFish, caps, report path, opinion label, no links in chat", () => {
  for (const text of [core.RESPONSE_PROMPT_READ, core.RESPONSE_TAIL("Отклик · X", { read: true })]) {
    assert.match(text, /ctx_execute/)
    assert.match(text, /TinyFish ONLY through `?ctx_execute/i)
    assert.match(text, /tinyfish search query/)
    assert.match(text, /tinyfish fetch content get/)
    assert.match(text, /3 searches/i)
    assert.match(text, /3 fetches/i)
    assert.match(text, /scratchpad\/reports\/web-<slug>-<date>\.md/)
    assert.match(text, /web-report/)
    assert.match(text, /Response's take:/)
    assert.match(text, /at most 8 lines/i)
    assert.match(text, /Key facts:/)
    assert.match(text, /[Ll]inks? and URLs are NEVER in the chat body/)
    assert.match(text, /[Rr]aw (?:fetched )?pages? never/i)
    assert.match(text, /project (?:data|files)/i)
  }
})

test("Response tool set exposes ctx_execute only, never direct web tools or shell", () => {
  assert.ok(core.RESPONSE_TOOLS.includes("ctx_execute"))
  for (const name of ["read", "grep", "glob", "list"]) assert.ok(core.RESPONSE_TOOLS.includes(name), name)
  for (const name of ["tinyfish_search", "tinyfish_fetch_content", "websearch", "webfetch", "execute", "shell", "bash", "edit", "write"])
    assert.equal(core.RESPONSE_TOOLS.includes(name), false, name)
  assert.equal(core.RESPONSE_WEB.searches, 3)
  assert.equal(core.RESPONSE_WEB.fetches, 3)
})

test("gate.ts and roles.ts carry the Response web enforcement hooks (source pins)", async () => {
  const { readFileSync } = await import("node:fs")
  const gate = readFileSync(new URL("../plugins/gate.ts", import.meta.url), "utf8")
  const roles = readFileSync(new URL("../plugins/roles.ts", import.meta.url), "utf8")
  assert.match(gate, /!core\.RESPONSE_TOOLS\.includes\(name\)/)
  assert.match(gate, /__gateResponseWeb/)
  assert.match(gate, /at: "response-web"/)
  assert.match(roles, /RESPONSE_MAX_SEARCHES = 3/)
  assert.match(roles, /RESPONSE_MAX_FETCHES = 3/)
  assert.match(roles, /DENY_RESPONSE_WEB/)
  assert.match(roles, /__gateResponseWeb/)
  const report = readFileSync(new URL("../tools/gate-report.mjs", import.meta.url), "utf8")
  assert.match(report, /response-web \(TinyFish via ctx_execute\)/)
  assert.match(report, /hand-overs \$\{webHops\}/)
  assert.match(report, /Response tokens/)
})
