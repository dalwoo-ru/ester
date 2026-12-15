import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

const prompt = readFileSync(new URL("../agents/orchestrator.md", import.meta.url), "utf8")
const contradiction = prompt.split("\n").find(line => line.includes("builder returned contradiction instead of result"))
const analysis = prompt.split("\n").find(line => line.includes("check = format-only or none"))

test("evidenced partial conflicts are terminal without another round or a log check", () => {
  assert.match(contradiction, /DIR vs project materials.*re-issue a compliant DIR/)
  assert.match(contradiction, /ST=partial.*CHK green \(present, no failure\).*concrete witness \(numbers or file:line\)/)
  assert.match(contradiction, /CONFLICT=.*or RESULT naming it.*terminal: accept now/)
  assert.match(contradiction, /no re-DIR, no `subagent_log`, no refutation round/)
  assert.match(contradiction, /decide from the report, overriding rule 0 log-first for partials/)
  assert.match(contradiction, /exactly one specific question only if a named fact needed for the human's decision is missing/)
  assert.match(analysis, /success report not accepted.*One round/)
})
