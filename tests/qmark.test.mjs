import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

test("question triage keeps context answers, missing facts and mixed requests explicit", () => {
  const prompt = readFileSync(new URL("../agents/orchestrator.md", import.meta.url), "utf8")
  const triage = prompt.split("0. Triage")[1].split("\n1. WORK:")[0]
  assert.match(triage, /msg with `\?`[\s\S]*answer the actual question/)
  assert.match(triage, /progress\/context\/state question answerable from context = TALK: answer in Russian from context first/)
  assert.match(triage, /facts are missing → WORK with a question-DIR; answer from the builder's findings/)
  assert.match(triage, /Mixed \(question \+ work\) → WORK; answer the actual question in Russian/)
  assert.match(triage, /never merely paraphrase status or silently launch work/)
})
