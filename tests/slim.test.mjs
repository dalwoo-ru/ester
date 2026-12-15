import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"

const source = readFileSync(new URL("../plugins/roles.ts", import.meta.url), "utf8")
const temp = mkdtempSync(join(realpathSync(tmpdir()), "slim-test-"))
const pluginPath = join(temp, "roles.ts")
writeFileSync(pluginPath, source
  .replace('import { Plugin } from "@opencode/plugin"', "const Plugin = { define: value => value }")
  .replace('import { Database } from "bun:sqlite"', "const Database = undefined"))
const { slimReport, dedupeReports } = await import(pathToFileURL(pluginPath))
process.on("exit", () => rmSync(temp, { recursive: true, force: true }))

const longResult = Array.from({ length: 60 }, (_, i) => `k${i}=${i * 7}`).join("; ")

test("done report: ST/CHK/F/DOC kept, RESULT capped ≤300 at a separator, ERR boilerplate and DOUBT dropped", () => {
  const verbose = `ST=done; CHK=node --test → 50/50 ✓; F=roles.ts, slim.test.mjs; DOC=scratchpad/reports/x.md; RESULT=${longResult}; DOUBT=maybe the cap is tight for prose conclusions here\nERR=browser.tabs.open: Unknown tool ×40; execute allowed for one call only (quoted) ×40`
  const slim = slimReport(verbose)
  assert.match(slim, /^ST=done; CHK=node --test → 50\/50 ✓; F=roles\.ts, slim\.test\.mjs; DOC=scratchpad\/reports\/x\.md; RESULT=/)
  const result = slim.split("RESULT=")[1]
  assert.ok(result.length <= 300, `RESULT ${result.length} chars > 300`)
  assert.doesNotMatch(result, /k59=413/)
  assert.doesNotMatch(slim, /ERR=|DOUBT=|Unknown tool|one call only/)
})

test("partial report: CONFLICT excerpt ≤160 with witness kept, ERR kept ≤160 (affects result)", () => {
  const verbose = [
    "ST=partial",
    "CHK=go test → red 1/9 (loop/PROJECT.md:34)",
    "F=none",
    "DOC=scratchpad/reports/y.md",
    "RESULT=conflict: gate in edit session vs results/c14/n-turns.jsonl:12 numbers; " + "detail ".repeat(60),
    "CONFLICT=DIR demands a gate run vs PROJECT.md:34 forbids measurements in edit sessions; witness results/c14/n-turns.jsonl:12",
    "ERR=measure4.sh exit 1: refused in edit session; denied tool call: execute (verbatim denial text)",
  ].join("\n")
  const slim = slimReport(verbose)
  assert.match(slim, /^ST=partial; CHK=go test → red 1\/9 \(loop\/PROJECT\.md:34\); F=none; DOC=scratchpad\/reports\/y\.md; RESULT=conflict: gate in edit session vs results\/c14\/n-turns\.jsonl:12/)
  const result = slim.split("RESULT=")[1].split("; CONFLICT=")[0]
  assert.ok(result.length <= 300, `RESULT ${result.length} > 300`)
  assert.ok(slim.split("CONFLICT=")[1].split("; ERR=")[0].length <= 160)
  assert.match(slim.split("CONFLICT=")[1], /PROJECT\.md:34|results\/c14/)
  const err = slim.split("ERR=")[1]
  assert.ok(err.length <= 160, `ERR ${err.length} > 160`)
  assert.match(err, /exit 1/)
})

test("short machine report and non-ST prose pass through (DOUBT=none dropped from machine reports)", () => {
  assert.equal(slimReport("ST=done; RESULT=42"), "ST=done; RESULT=42")
  assert.equal(slimReport("ST=done; CHK=x → ok; RESULT=fixed; DOUBT=none"), "ST=done; CHK=x → ok; RESULT=fixed")
  assert.equal(slimReport("report of builder"), "report of builder")
  assert.equal(slimReport(""), "")
})

test("cap never cuts inside a value when a separator fits in the second half", () => {
  const value = "a=1; " + "y".repeat(240) + "; b=22222; " + "x".repeat(400)
  const slim = slimReport(`ST=done; RESULT=${value}`)
  const result = slim.split("RESULT=")[1]
  assert.ok(result.length <= 300)
  assert.doesNotMatch(result, /xxx$/)
})

test("dedupeReports: delivered slim copy stubs the background duplicate; undelivered copy is slimmed, running untouched", () => {
  const report = `ST=done; CHK=x → ok; F=a.ts; DOC=none; RESULT=${longResult}; DOUBT=none; ERR=browser.tabs.open: Unknown tool`
  const slim = slimReport(report)
  const notice = (id, body, state = "completed") =>
    `<background-result kind="subagent" sessionID="${id}" state="${state}">\n${body}\n</background-result>`
  const messages = [
    { role: "tool", content: [{ type: "tool-result", result: { type: "text", value: `sessionID: ses_a\n${slim}` } }] },
    { role: "user", content: [{ type: "text", text: notice("ses_a", report) }] },
    { role: "user", content: [{ type: "text", text: notice("ses_b", report) }] },
    { role: "user", content: [{ type: "text", text: notice("ses_b", report, "running") }] },
  ]
  const cut = dedupeReports(messages)
  assert.equal(cut, 2)
  assert.match(messages[1].content[0].text, /same report as the subagent tool result above/)
  assert.equal(messages[2].content[0].text, `<background-result kind="subagent" sessionID="ses_b" state="completed">${slim}</background-result>`)
  assert.equal(messages[3].content[0].text, notice("ses_b", report, "running"))
  const again = JSON.stringify(messages)
  assert.equal(dedupeReports(messages), 0)
  assert.equal(JSON.stringify(messages), again, "stable on the next request")
})

test("report rule carries the slim contract: details in DOC, NUMBERS/RESULT ≤300 chars, plain English, ERR only if it affects the result", () => {
  const rule = source.match(/const REPORT_RULE = "([\s\S]*?)"\n/)[1]
  assert.match(rule, /ST=<done\|partial\|blocked>; TOPIC=.*CHK=.*F=.*DOC=.*NUMBERS=.*RESULT=/)
  assert.match(rule, /≤300 chars/)
  assert.match(rule, /plain short English sentences, no abbreviations/)
  assert.doesNotMatch(rule, /hanzi wherever|readability irrelevant/)
  assert.match(rule, /`ERR=` inline only if it affects the result/)
  assert.match(rule, /full details first to the DOC file/)
  assert.match(rule, /re-read the exact DOC lines here \(builder side\)/)
  assert.doesNotMatch(rule, /≤60 tok|ERR=none|outside every report length cap/)
})


test("NUMBERS and TOPIC fields survive slimming verbatim (2026-12-15: numbers were cut by the old 120-char RESULT cap)", () => {
  const slim = slimReport("ST=done; TOPIC=c35 base vs P1 measure; CHK=x → ok; F=none; DOC=d.md; NUMBERS=S0 5/5; S1 chat 15.0/15; routing-block 210640.05u (2SE 5236.2u); RESULT=P1 within noise; DOUBT=none")
  assert.equal(slim, "ST=done; TOPIC=c35 base vs P1 measure; CHK=x → ok; F=none; DOC=d.md; NUMBERS=S0 5/5; S1 chat 15.0/15; routing-block 210640.05u (2SE 5236.2u); RESULT=P1 within noise")
})
