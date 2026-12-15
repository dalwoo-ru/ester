import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

// 2026-12-15: outside Ester (agent ≠ auto) no gate signature line is handed to the model, and it copied the
// `Ester · …` ending from chat history. Non-auto role notes carry one constant sentence against it; auto adds nothing.
const source = readFileSync(new URL("../plugins/roles.ts", import.meta.url), "utf8")

test("builder/executor role note forbids a copied Ester signature", () => {
  const note = source.match(/const BUILDER_NOTE = \[([\s\S]*?)\]\.join/)[1]
  assert.match(note, /NOT_ESTER/)
  assert.match(source, /const NOT_ESTER = "Not an Ester turn \(agent ≠ auto\): never end a reply with an `Ester · …` signature line/)
})

test("orchestrator note adds the sentence for manual/legacy agents only, never for auto (Ester keeps its gate line)", () => {
  const note = source.match(/const ORCHESTRATOR_NOTE = \(agent\?: string\) => \[([\s\S]*?)\]\.join/)[1]
  assert.match(note, /\.\.\.\(agent === AUTO_AGENT \? \[\] : \[NOT_ESTER\]\)/)
})
