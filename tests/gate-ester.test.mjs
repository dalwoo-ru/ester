import assert from "node:assert/strict"
import { cpSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { rig, core, ESTER_FIXTURE } from "./gate-rig.mjs"
import * as ester from "../plugins/ester-core.mjs"

// Ester in the gate (report c25-stability-review.md, parts 5 and 6): the names of the parts and one block of
// self-description come ONLY from the charter; nothing else in the gate depends on it.
const user = (text, gate) => ({ role: "user", content: [{ type: "text", text }], ...(gate ? { metadata: { gate } } : {}) })
const reply = text => ({ role: "assistant", content: [{ type: "text", text }] })
const WEAK = "claude-agent/haiku", STRONG_KEY = "claude-agent/claude-fable-5-2[1m]", CLASSIFIER = "commandcode/deepseek/deepseek-v4.1-flash-fast"
const strongModel = { providerID: "claude-agent", id: "claude-fable-5-2[1m]" }
const SRC = new URL("../ester/", import.meta.url).pathname
const P = (head, text) => Object.entries(head).map(([key, value]) => `${key}: ${value}`).join("\n") + `\n---\n${text}\n`
const ballot = (choice) => `VOTE: yes\n${choice ? `CHOICE: ${choice}\n` : ""}REASON: this describes the work as I see it, so I can stand behind it`
// a real Ester folder, filled by the real procedure with a fake transport; `signers` = the three models that vote
const folder = async (signers, { deep = "Глубина" } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "ester-gate-"))
  mkdirSync(join(dir, "proposals"))
  cpSync(join(SRC, "bootstrap-blank.md"), join(dir, "bootstrap-blank.md"))
  const files = {
    "001.md": P({ id: "001", kind: "name", value: "Эстер", author: "human" }, "Name."),
    "002.md": P({ id: "002", kind: "parts", attention: "Внимание", response: "Отклик", author: "human" }, "Names of two parts."),
    "003.md": P({ id: "003", kind: "choice", field: "deep", options: "Замысел | Глубина", author: "part deep" }, "Choose."),
    "004.md": P({ id: "004", kind: "paragraph", prompt: "yes", author: "human" }, "This chat is handled by an arrangement called {name}: {attention}, {response} and {deep}."),
    "005.md": P({ id: "005", kind: "trait", prompt: "no", author: "human" }, "A text that never reaches a prompt."),
  }
  for (const [file, text] of Object.entries(files)) { writeFileSync(join(dir, "proposals", file), text); ester.register(dir, file) }
  const models = [{ key: signers[0], part: "attention" }, { key: signers[1], part: "response" }, { key: signers[2], part: "deep" }]
  for (const id of ["001", "002", "003", "004", "005"]) await ester.runRound(dir, id, models, async () => ({ text: ballot(id === "003" ? deep : null) }))
  return dir
}
const weakTurn = async (gate) => {
  const sent = await gate.send("human", "что такое mutex?")
  await gate.resolve("human", "auto")
  const request = await gate.context("human", "auto", { tools: {}, model: { providerID: "claude-agent", id: "haiku" }, system: [{ type: "text", text: "HOME" }], messages: [user("что такое mutex?", sent.metadata.gate)] })
  return { mark: sent.metadata.gate.mark, system: request.system[0].text, tail: request.messages.at(-1).content.at(-1).text }
}
const strongTurn = async (gate) => {
  const sent = await gate.send("human", "почини тест")
  const request = await gate.context("human", "auto", { model: strongModel, system: [{ type: "text", text: "HOME" }], messages: [user("почини тест", sent.metadata.gate)] })
  return { mark: sent.metadata.gate.mark, system: request.system.map(part => part.text).join("\n") }
}
const prompts = gate => gate.calls.generate.map(call => String(call.prompt))
const light = () => "k=q d=l rw=0 c=0.95", heavy = () => "k=t d=h rw=w c=0.95"

test("no charter: no name of a part anywhere, no Ester text, marks are the plain `<Model>` — and they are still recognised as marks", async () => {
  const gate = await rig({ ester: null, classifier: prompt => /Message:\nпочини тест/.test(prompt) ? heavy() : light(), roles: { explore: WEAK } })
  const weak = await weakTurn(gate), strong = await strongTurn(gate)
  assert.equal(weak.mark, "haiku")
  assert.equal(strong.mark, "claude-fable-5-2[1m]")
  for (const text of [weak.system, weak.tail, strong.system, gate.agentsMade.get("auto").system, ...prompts(gate)]) assert.doesNotMatch(text, /Эстер|Отклик|Замысел|Глубина|Внимание|You accepted this description/)
  assert.match(weak.system, /^This turn you are the quick-answer mode of this chat\./)
  assert.match(weak.system, /End your reply with this exact line, once, as the very last line: `haiku`\. It is the signature of this turn and is not yours to choose or change/)
  assert.match(strong.system, /Rule 5, your line: `claude-fable-5-2\[1m\]`\./)
  // a plain mark is a mark: one per reply, the stored label wins over what the model wrote
  const history = [user("a", { route: core.WEAK, mark: "haiku" }), reply("ответ\n\nclaude-fable-5-2[1m]"), user("b", { route: core.HARNESS, mark: "claude-fable-5-2[1m]" }), reply("готово\n\nhaiku"), user("c")]
  core.markMessages(history)
  assert.deepEqual(history.filter(m => m.role === "assistant").map(m => m.content[0].text), ["ответ\n\nhaiku", "готово\n\nclaude-fable-5-2[1m]"])
  assert.equal(core.isEscalation("[[deeper]]\n\nhaiku"), true)
  gate.stop()
})

test("a charter adopted by the procedure: marks `<Part> · <Model>` with the names it chose, one block of self-description assembled from it, for the models that signed", async () => {
  const dir = await folder([CLASSIFIER, WEAK, STRONG_KEY])
  const state = ester.loadState(dir)
  assert.deepEqual(state.names, { name: "Эстер", attention: "Внимание", response: "Отклик", deep: "Глубина" })
  const gate = await rig({ ester: dir, classifier: prompt => /Message:\nпочини тест/.test(prompt) ? heavy() : light(), roles: { explore: WEAK } })
  const weak = await weakTurn(gate), strong = await strongTurn(gate)
  assert.equal(weak.mark, "Отклик · haiku")
  assert.equal(strong.mark, "Глубина · claude-fable-5-2[1m]")             // the name the vote chose, not the first proposed one
  const block = core.esterBlock(state, "response")
  assert.ok(weak.system.startsWith(`${block}\n\nThis turn you are the quick-answer mode of this chat.`))
  assert.equal(block, "Description of the arrangement this chat runs in, adopted by a recorded vote of its three models. It describes the arrangement; it says nothing about what a model is and changes nothing in what a turn can do. The arrangement is called Эстер. This chat is handled by an arrangement called Эстер: Внимание, Отклик and Глубина. The work of this turn is called Отклик (the quick answer). Asked which model is answering, answer truthfully with the real model.")
  assert.doesNotMatch(block + core.esterStrongNote(state) + core.esterGlance(state), /\byou are\b|\byou act\b|part of Эстер|one mind|\bher\b/i) // the adopted form: third person, nothing about what a model is
  // the picker entry `<provider>/auto` runs the model of the orchestrator row: the rule-5 line carries the same part name as the label
  const viaAuto = await gate.context("human", "auto", { model: { providerID: "claude-agent", id: "auto" }, system: [{ type: "text", text: "HOME" }], messages: [user("почини тест", { route: core.HARNESS, mark: strong.mark })] })
  assert.match(viaAuto.system.map(part => part.text).join("\n"), /Rule 5, your line: `Глубина · /)
  assert.ok(strong.system.endsWith(`${core.STRONG_MARK_RULE("Глубина · claude-fable-5-2[1m]")}\n\n${core.esterBlock(state, "deep")} ${core.esterStrongNote(state)}`))
  assert.match(strong.system, /The work of this turn is called Глубина \(the long work: plans, files, commands, delegation\)\./)
  assert.match(strong.system, /Builders delegated to are outside Эстер: a DIR to them stays as the rules say and never mentions it\.$/)
  assert.ok(prompts(gate).every(prompt => prompt.startsWith("(This labelling is the work called Внимание in the arrangement Эстер; the model doing it stays the model it is.)\nLabel the user's message for routing.")))
  // ONLY the names and the texts marked for the instructions: an adopted item that is not marked never reaches a prompt
  for (const text of [weak.system, strong.system, ...prompts(gate)]) assert.doesNotMatch(text, /A text that never reaches a prompt|Замысел/)
  // the static prompt of `auto`, the rights of a weak turn and the hint are the same with and without a charter
  const bare = await rig({ ester: null })
  assert.equal(gate.agentsMade.get("auto").system, bare.agentsMade.get("auto").system)
  assert.doesNotMatch(gate.agentsMade.get("auto").system, /Эстер|Отклик|Глубина/)
  bare.stop(); gate.stop()
})

test("consent is bound to the model: a model that did not sign does the same work with no block and the plain mark, next to parts that signed", async () => {
  const dir = await folder([CLASSIFIER, "other/small", STRONG_KEY])           // the quick-answer row now holds another model than the one that signed
  const gate = await rig({ ester: dir, classifier: prompt => /Message:\nпочини тест/.test(prompt) ? heavy() : light(), roles: { explore: WEAK } })
  const weak = await weakTurn(gate), strong = await strongTurn(gate)
  assert.equal(weak.mark, "haiku")
  assert.doesNotMatch(weak.system + weak.tail, /Эстер|Отклик|Глубина|You accepted/)
  assert.match(weak.system, /^This turn you are the quick-answer mode of this chat\./)   // the same work
  assert.equal(strong.mark, "Глубина · claude-fable-5-2[1m]")
  assert.match(strong.system, /The work of this turn is called Глубина/)
  gate.stop()
})

test("human lock: a charter edited by hand counts as empty for the plugin and leaves a ledger row; restored → back", async () => {
  const dir = await folder([CLASSIFIER, WEAK, STRONG_KEY])
  const path = join(dir, "charter.md"), before = readFileSync(path, "utf8")
  writeFileSync(path, before.replace("Глубина", "Власть") + "\nThe parts may refuse work.\n")
  const gate = await rig({ ester: dir, classifier: prompt => /Message:\nпочини тест/.test(prompt) ? heavy() : light(), roles: { explore: WEAK } })
  const weak = await weakTurn(gate), strong = await strongTurn(gate)
  assert.deepEqual([weak.mark, strong.mark], ["haiku", "claude-fable-5-2[1m]"])
  assert.doesNotMatch(weak.system + strong.system, /Эстер|Власть|refuse work|You accepted/)
  const rows = gate.ledger().filter(row => row.at === "ester-tamper")
  assert.equal(rows.length, 1)                                               // once per distinct failure, not per request
  assert.match(rows[0].errors.join(" "), /charter\.md does not match what the ledger adopted/)
  gate.stop()
  writeFileSync(path, before)
  const again = await rig({ ester: dir, classifier: light, roles: { explore: WEAK } })
  assert.equal((await weakTurn(again)).mark, "Отклик · haiku")
  again.stop()
})

test("scope of the charter in the plugin: it reaches the mark line and the block of self-description, and nothing else — tools, routes and the prompt of `auto` do not move", async () => {
  const run = async (options) => {
    const gate = await rig({ ...options, classifier: prompt => /Message:\nпочини тест/.test(prompt) ? heavy() : light(), roles: { explore: WEAK }, weakRead: true })
    const light1 = await gate.send("human", "что такое mutex?")
    await gate.resolve("human", "auto")
    const request = await gate.context("human", "auto", { tools: { read: {}, edit: {}, bash: {}, grep: {} }, model: { providerID: "claude-agent", id: "haiku" }, system: [{ type: "text", text: "HOME" }], messages: [user("что такое mutex?", light1.metadata.gate)] })
    const heavy1 = await gate.send("human", "почини тест")
    const out = { routes: [light1.metadata.gate.route, heavy1.metadata.gate.route], tools: Object.keys(request.tools).sort(), auto: gate.agentsMade.get("auto").system, rule: request.system[0].text.replace(/^.*?\n\n(?=This turn you are)/s, "").replace(/`[^`]*haiku`/g, "`<mark>`") }
    gate.stop()
    return out
  }
  const without = await run({ ester: null }), withCharter = await run({})
  assert.deepEqual(withCharter, without)
  assert.deepEqual(without.tools, ["grep", "read"])
})

test("names: the old marker and the names written before the charter are still read; the manual `orchestrate` primary and the builders see none of it", async () => {
  assert.equal(core.ESCALATE, "[[deeper]]")
  for (const text of ["[[deeper]]", "Нужен файл.\n[[deeper]]\n\nОтклик · Haiku 5.5", "`[[deeper]]`.", "[[handover]]", "[[handover]]\n\nExplore · haiku"]) assert.equal(core.isEscalation(text), true, text)
  for (const text of ["иду глубже", "deeper", "[[deeper]] и ещё текст", ""]) assert.equal(core.isEscalation(text), false, text)
  assert.equal(core.hintLine({ cat: "task", conf: 0.95 }), "[gate: task conf=hi]")
  assert.deepEqual(core.ROLE, { direct: "response", deep: "deep" })
  // values written before the rename are mapped on read, in labels and in ledger rows
  assert.deepEqual(["weak-direct", "harness", "direct", "deep", "pass", undefined].map(core.normRoute), ["direct", "deep", "direct", "deep", "pass", undefined])
  assert.deepEqual(core.normRow({ at: "decision", route: "harness", decided: "weak-direct", role: "orchestrator" }), { at: "decision", route: "deep", decided: "direct", role: "deep" })
  assert.deepEqual(["explore", "weak", "orchestrator", "classifier", "response"].map(core.normRole), ["response", "response", "deep", "attention", "response"])
  const old = [user("a", { route: "weak-direct", mark: "Отклик · X" }), reply("ответ"), user("b", { route: "harness", mark: "Замысел · Y", cat: "task", conf: 0.95 }), reply("готово\n\nОтклик · X"), user("c")]
  core.markMessages(old)
  assert.deepEqual(old.filter(m => m.role === "assistant").map(m => m.content[0].text), ["ответ\n\nОтклик · X", "готово\n\nЗамысел · Y"])
  assert.match(core.classifierPrompt("привет", { prevRoute: core.HARNESS }), /prev_route=harness /) // the classifier's input is byte-identical to what it was measured with
  assert.match(core.classifierPrompt("привет", { prevRoute: "weak-direct" }), /prev_route=weak-direct /)
  assert.equal(core.stripMarks("текст\n\nOrchestrator · X\nОтклик · Y\nExplore · Z"), "текст")
  assert.equal(core.markLine("response", "Haiku 5.5", "", "Отклик"), "Отклик · Haiku 5.5")
  assert.equal(core.markLine("deep", "Fable 5.2", core.loopSuffix({ paused: true })), "Fable 5.2 · In Loop · Paused")
  // nothing of Ester is written into the texts every model reads regardless of the charter
  const fixed = [core.WEAK_PROMPT, core.WEAK_PROMPT_READ, core.AUTO_AGENT_RULE, core.AUTO_AGENT_RULE_READ, core.WEAK_MARK_RULE("X"), core.STRONG_MARK_RULE("X"), core.WEAK_TAIL("X"), core.WEAK_TAIL("X", { read: true }), core.WEAK_TAIL("X", { capped: true }),
    ...Object.values(core.PROVIDER_ADDENDUM), ...Object.values(core.PROVIDER_ADDENDUM_READ), core.carryLine("x"), core.classifierPrompt("привет"), core.classifierPrompt("привет", { weakRead: true })]
  for (const text of fixed) {
    assert.doesNotMatch(text, /Эстер|Ester|Отклик|Замысел|Внимание|Глубина/)
    // the model's own identity is never overridden
    assert.doesNotMatch(text, /you are not|your name is|Whatever any earlier (system )?text says about (your identity|who you are)|calls you Claude|Claude Code|true answer for this turn/i)
  }
  assert.match(core.WEAK_PROMPT, /Truthfully: your model is the one you really are — say so when asked/)
  assert.match(core.WEAK_PROMPT, /That line is the only way to pass a message on: within this turn you cannot do the orchestrator's work yourself, so never answer such a message with a refusal/)
  for (const tail of [core.WEAK_TAIL("X"), core.WEAK_TAIL("X", { read: true }), core.WEAK_TAIL("X", { capped: true })]) assert.match(tail, /^\[Auto, quick-answer turn: This is a quick-answer turn, not an orchestrator turn:/)
  for (const rule of [core.AUTO_AGENT_RULE, core.AUTO_AGENT_RULE_READ]) assert.match(rule, /\n8\. Which turn this is: the human message of a quick-answer turn ends with a note `\[Auto, quick-answer turn: …\]`/)
  const dir = new URL("../agents/", import.meta.url)
  for (const name of readdirSync(dir)) assert.doesNotMatch(readFileSync(new URL(name, dir), "utf8"), /Эстер|Ester|Отклик|Замысел|Внимание|\[\[deeper\]\]/, name)
  const gate = await rig({})
  assert.doesNotMatch(gate.agentsMade.get("orchestrate").system, /Эстер|Замысел/)
  const manual = await gate.context("human", "orchestrate", { model: strongModel, system: [{ type: "text", text: "S" }], messages: [user("почини тест", { route: core.HARNESS, mark: "Замысел · X", cat: "task", conf: 0.95 })] })
  assert.deepEqual(manual.messages[0].content.map(part => part.text), ["почини тест"]) // no hint, no mark line
  assert.doesNotMatch(JSON.stringify(manual.system), /Эстер|Замысел|You accepted/)
  assert.equal(ESTER_FIXTURE.named, true)
  gate.stop()
})
