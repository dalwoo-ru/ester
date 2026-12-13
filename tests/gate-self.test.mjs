import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { rig, core } from "./gate-rig.mjs"

// Binary gate (human decision 2026-12-12): there is no strong-self route. A hard question is a plain orchestrator turn —
// same model, same prompt, same tool list as a work order (one cache prefix); the orchestrator itself decides whether it
// answers directly (rule 0 KNOW) or delegates. No tag in the message, no per-turn prompt or tool change.
const prompt = readFileSync(new URL("../agents/orchestrate.md", import.meta.url), "utf8")
// baseline = the COMMITTED live prompt (the working tree of harness/ may hold someone's unfinished edits).
// Hermetic: find the enclosing git checkout by walking up from this file (never a fixed ../../../.. depth),
// and never throw when it is absent or has no harness/ history (this snapshot has none): the migration-diff
// test then skips, while the prompt-content tests below still run and still fail on old code.
const live = (() => {
  try {
    let dir = dirname(fileURLToPath(import.meta.url))
    while (true) {
      if (existsSync(join(dir, ".git"))) {
        try { return execFileSync("git", ["show", "HEAD:harness/agents/orchestrator.md"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) } catch { return null }
      }
      const up = dirname(dir)
      if (up === dir) return null
      dir = up
    }
  } catch { return null }
})()
const sources = ["gate.ts", "gate-core.mjs", "roles.ts"].map(name => readFileSync(new URL(`../plugins/${name}`, import.meta.url), "utf8")).join("\n")
const body = text => text.split("---").slice(2).join("---")

test("no third route: no strong-self, no ROUTE=self tag, no general role anywhere in the gate", () => {
  assert.doesNotMatch(sources, /strong-self|ROUTE=self|SELF_TAG|GENERAL_PROMPT|__harnessBuilderPick/)
  assert.deepEqual(Object.keys(core.ROLE), [core.RESPONSE, core.HARNESS])
  assert.equal(core.SELF, undefined)
})

test("hard question = the same orchestrator request as a work order: text, system and tools untouched", async () => {
  const seen = []
  for (const verdict of ["d=h rw=0 c=0.9", "d=e rw=1 c=0.9", "d=e rw=0 c=0.5"]) {
    const gate = await rig({ classifier: () => verdict })
    const { event, during } = await gate.turn("human", "объясни CAP-теорему на примере")
    assert.equal(event.prompt.text, "объясни CAP-теорему на примере")
    assert.equal(event.metadata.gate.route, "deep")
    assert.equal(globalThis.__gateRole("human"), undefined)
    assert.deepEqual([gate.decisions()[0].role, gate.calls.switchAgent, gate.calls.switchModel], ["deep", [], []])
    seen.push(JSON.stringify([during.requestModel, during.tools, during.system]))
    gate.stop()
  }
  assert.equal(new Set(seen).size, 1) // one prefix for every strong turn
})

test("control: hard rule and classifier failure are plain orchestrator turns too", async () => {
  const cases = [["запусти тесты", () => "d=e rw=0 c=0.99"], ["Loop watchdog: объясни CAP-теорему", () => "d=e rw=0 c=0.9"],
    ["объясни CAP-теорему на примере", () => { throw new Error("down") }], ["объясни CAP-теорему на примере", () => "medium"]]
  for (const [text, attention] of cases) {
    const gate = await rig({ classifier: attention })
    const { event, during } = await gate.turn("human", text)
    assert.equal(event.prompt.text, text)
    assert.equal(event.metadata.gate.route, "deep")
    assert.deepEqual([during.tools, during.system], [["read", "subagent"], "HOME AGENT PROMPT"])
    gate.stop()
  }
})

test("orchestrator prompt (ONE file, `orchestrate` and the orchestrator behind `auto`): rule 0 = the four categories + the advisory gate hint; rules 1–4 as live", () => {
  const triage = body(prompt).split("0. Triage")[1].split("\n1. TASK:")[0]
  for (const head of ["QUESTION → answer.", "TASK → hand to executor:", "PROPOSAL → answer + propose:", "UNCLEAR → ask:", "Mixed → the highest-need category, Task > Proposal > Question;"]) assert.ok(triage.includes(`   - ${head}`), head)
  assert.doesNotMatch(body(prompt), /\b(WORK|TALK|KNOW)\b/) // the old set is gone everywhere
  assert.match(triage, /zero tool calls[^\n]*If facts are missing[^\n]*→ rule 1 with a question-DIR/)            // question: answer, or find the facts
  assert.match(triage, /PROPOSAL[^\n]*nothing is executed until the human agrees — their yes = TASK/)
  assert.match(triage, /Gate hint: [^\n]*`\[gate: <question\|task\|proposal\|unclear> conf=<lo\|hi>\]`[^\n]*you disagree → your triage wins; `question` never stops you from delegating when facts are missing; the hint never changes your rights\. No hint → triage yourself\./)
  // rule 2 differs from live in one thing: no `STATUS: <word>` last line (the mark line is the only fixed last line)
  assert.doesNotMatch(prompt, /STATUS:/)
})

test("orchestrator prompt migration diff vs the committed live prompt", { skip: live ? false : "no harness/agents/orchestrator.md at HEAD of this checkout" }, () => {
  const [mine, theirs] = [prompt, live].map(text => body(text).split("\n"))
  // what changed against the live prompt: the triage bullets of rule 0 and three words that name a category
  const gone = theirs.filter(line => !mine.includes(line)).map(line => line.trim().slice(0, 14))
  assert.deepEqual(gone, ["0. Triage ever", "- A msg with `", "- WORK: needs ", "- TALK: answer", "- UNCLEAR: two", "- Mixed (quest", "Tool result `S", "1. WORK: turn ", "2. Human reply", "4. Never run c"])
  assert.equal(mine.filter(line => !theirs.includes(line)).length, 11)
  for (const rule of ["3. Acceptance:", "   Loop (human says"]) assert.ok(mine.some(line => line.startsWith(rule)) && theirs.filter(line => line.startsWith(rule)).every(line => mine.includes(line)), rule)
})
