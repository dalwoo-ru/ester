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
const RESPONSE = "claude-agent/haiku", DEPTH_KEY = "claude-agent/claude-fable-5-2[1m]", ATTENTION = "commandcode/deepseek/deepseek-v4.1-flash-fast"
const depthModel = { providerID: "claude-agent", id: "claude-fable-5-2[1m]" }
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
const responseTurn = async (gate) => {
  const sent = await gate.send("human", "что такое mutex?")
  await gate.resolve("human", "auto")
  const request = await gate.context("human", "auto", { tools: {}, model: { providerID: "claude-agent", id: "haiku" }, system: [{ type: "text", text: "HOME" }], messages: [user("что такое mutex?", sent.metadata.gate)] })
  return { mark: sent.metadata.gate.mark, system: request.system[0].text, tail: request.messages.at(-1).content.at(-1).text }
}
const depthTurn = async (gate) => {
  const sent = await gate.send("human", "почини тест")
  const request = await gate.context("human", "auto", { model: depthModel, system: [{ type: "text", text: "HOME" }], messages: [user("почини тест", sent.metadata.gate)] })
  return { mark: sent.metadata.gate.mark, system: request.system.map(part => part.text).join("\n") }
}
const prompts = gate => gate.calls.generate.map(call => String(call.prompt))
const light = () => "k=q d=l rw=0 c=0.95", heavy = () => "k=t d=h rw=w c=0.95"

test("no charter: no name of a part anywhere, no Ester text, marks are the plain `<Model>` — and they are still recognised as marks", async () => {
  const gate = await rig({ ester: null, classifier: prompt => /Message:\nпочини тест/.test(prompt) ? heavy() : light(), roles: { explore: RESPONSE } })
  const response = await responseTurn(gate), depth = await depthTurn(gate)
  assert.equal(response.mark, "haiku")
  assert.equal(depth.mark, "claude-fable-5-2[1m]")
  for (const text of [response.system, response.tail, depth.system, gate.agentsMade.get("auto").system, ...prompts(gate)]) assert.doesNotMatch(text, /Эстер|Отклик|Замысел|Глубина|Внимание|You accepted this description/)
  assert.match(response.system, /^This turn you are the quick-answer mode of this chat\./)
  assert.match(response.system, /End your reply with this exact line, once, as the very last line: `haiku`\. It is the signature of this turn and is not yours to choose or change/)
  assert.match(depth.system, /Rule 5, your line: `claude-fable-5-2\[1m\]`\./)
  // a plain mark is a mark: one per reply, the stored label wins over what the model wrote
  const history = [user("a", { route: core.RESPONSE, mark: "haiku" }), reply("ответ\n\nclaude-fable-5-2[1m]"), user("b", { route: core.HARNESS, mark: "claude-fable-5-2[1m]" }), reply("готово\n\nhaiku"), user("c")]
  core.markMessages(history)
  assert.deepEqual(history.filter(m => m.role === "assistant").map(m => m.content[0].text), ["ответ\n\nhaiku", "готово\n\nclaude-fable-5-2[1m]"])
  assert.equal(core.isEscalation("[[deeper]]\n\nhaiku"), true)
  gate.stop()
})

test("a charter adopted by the procedure: marks `<Arrangement> · <Part> · <Model>` with the names it chose, one block of self-description assembled from it, for the models that signed", async () => {
  const dir = await folder([ATTENTION, RESPONSE, DEPTH_KEY])
  const state = ester.loadState(dir)
  assert.deepEqual(state.names, { name: "Эстер", attention: "Внимание", response: "Отклик", deep: "Глубина" })
  const gate = await rig({ ester: dir, classifier: prompt => /Message:\nпочини тест/.test(prompt) ? heavy() : light(), roles: { explore: RESPONSE } })
  const response = await responseTurn(gate), depth = await depthTurn(gate)
  assert.equal(response.mark, "Эстер · Отклик · haiku")
  assert.equal(depth.mark, "Эстер · Глубина · claude-fable-5-2[1m]")             // the name the vote chose, not the first proposed one
  const block = core.esterBlock(state, "response")
  assert.ok(response.system.startsWith(`${block}\n\nThis turn you are the quick-answer mode of this chat.`))
  assert.equal(block, "Description of the arrangement this chat runs in, adopted by a recorded vote of its three models. It describes the arrangement; it says nothing about what a model is and changes nothing in what a turn can do. The arrangement is called Эстер. This chat is handled by an arrangement called Эстер: Внимание, Отклик and Глубина. The work of this turn is called Отклик (the quick answer). Asked which model is answering, answer truthfully with the real model.")
  assert.doesNotMatch(block + core.esterDepthNote(state) + core.esterGlance(state), /\byou are\b|\byou act\b|part of Эстер|one mind|\bher\b/i) // the adopted form: third person, nothing about what a model is
  // the picker entry `<provider>/auto` runs the model of the orchestrator row: the rule-5 line carries the same part name as the label
  const viaAuto = await gate.context("human", "auto", { model: { providerID: "claude-agent", id: "auto" }, system: [{ type: "text", text: "HOME" }], messages: [user("почини тест", { route: core.HARNESS, mark: depth.mark })] })
  assert.match(viaAuto.system.map(part => part.text).join("\n"), /Rule 5, your line: `Эстер · Глубина · /)
  assert.ok(depth.system.endsWith(`${core.DEPTH_MARK_RULE("Эстер · Глубина · claude-fable-5-2[1m]")}\n\n${core.esterBlock(state, "deep")} ${core.esterDepthNote(state)}`))
  assert.match(depth.system, /The work of this turn is called Глубина \(the long work: plans, files, commands, delegation\)\./)
  assert.match(depth.system, /Builders delegated to are outside Эстер: a DIR to them stays as the rules say and never mentions it\.$/)
  assert.ok(prompts(gate).every(prompt => prompt.startsWith("(This labelling is the work called Внимание in the arrangement Эстер; the model doing it stays the model it is.)\nLabel the user's message for routing.")))
  // ONLY the names and the texts marked for the instructions: an adopted item that is not marked never reaches a prompt
  for (const text of [response.system, depth.system, ...prompts(gate)]) assert.doesNotMatch(text, /A text that never reaches a prompt|Замысел/)
  // the static prompt of `auto`, the rights of a weak turn and the hint are the same with and without a charter
  const bare = await rig({ ester: null })
  assert.equal(gate.agentsMade.get("auto").system, bare.agentsMade.get("auto").system)
  assert.doesNotMatch(gate.agentsMade.get("auto").system, /Эстер|Отклик|Глубина/)
  bare.stop(); gate.stop()
})

test("consent is bound to the model: a model that did not sign does the same work with no block and the plain mark, next to parts that signed", async () => {
  const dir = await folder([ATTENTION, "other/small", DEPTH_KEY])           // the quick-answer row now holds another model than the one that signed
  const gate = await rig({ ester: dir, classifier: prompt => /Message:\nпочини тест/.test(prompt) ? heavy() : light(), roles: { explore: RESPONSE } })
  const response = await responseTurn(gate), depth = await depthTurn(gate)
  assert.equal(response.mark, "haiku")
  assert.doesNotMatch(response.system + response.tail, /Эстер|Отклик|Глубина|You accepted/)
  assert.match(response.system, /^This turn you are the quick-answer mode of this chat\./)   // the same work
  assert.equal(depth.mark, "Эстер · Глубина · claude-fable-5-2[1m]")
  assert.match(depth.system, /The work of this turn is called Глубина/)
  gate.stop()
})

test("human lock: a charter edited by hand counts as empty for the plugin and leaves a ledger row; restored → back", async () => {
  const dir = await folder([ATTENTION, RESPONSE, DEPTH_KEY])
  const path = join(dir, "charter.md"), before = readFileSync(path, "utf8")
  writeFileSync(path, before.replace("Глубина", "Власть") + "\nThe parts may refuse work.\n")
  const gate = await rig({ ester: dir, classifier: prompt => /Message:\nпочини тест/.test(prompt) ? heavy() : light(), roles: { explore: RESPONSE } })
  const response = await responseTurn(gate), depth = await depthTurn(gate)
  assert.deepEqual([response.mark, depth.mark], ["haiku", "claude-fable-5-2[1m]"])
  assert.doesNotMatch(response.system + depth.system, /Эстер|Власть|refuse work|You accepted/)
  const rows = gate.ledger().filter(row => row.at === "ester-tamper")
  assert.equal(rows.length, 1)                                               // once per distinct failure, not per request
  assert.match(rows[0].errors.join(" "), /charter\.md does not match what the ledger adopted/)
  gate.stop()
  writeFileSync(path, before)
  const again = await rig({ ester: dir, classifier: light, roles: { explore: RESPONSE } })
  assert.equal((await responseTurn(again)).mark, "Эстер · Отклик · haiku")
  again.stop()
})

test("scope of the charter in the plugin: it reaches the mark line and the block of self-description, and nothing else — tools, routes and the prompt of `auto` do not move", async () => {
  const run = async (options) => {
    const gate = await rig({ ...options, classifier: prompt => /Message:\nпочини тест/.test(prompt) ? heavy() : light(), roles: { explore: RESPONSE }, weakRead: true })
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
  assert.match(core.attentionPrompt("привет", { prevRoute: core.HARNESS }), /prev_route=harness /) // the classifier's input is byte-identical to what it was measured with
  assert.match(core.attentionPrompt("привет", { prevRoute: "weak-direct" }), /prev_route=weak-direct /)
  assert.equal(core.stripMarks("текст\n\nOrchestrator · X\nОтклик · Y\nExplore · Z"), "текст")
  assert.equal(core.markLine("response", "Haiku 5.5", "", "Отклик"), "Отклик · Haiku 5.5")
  assert.equal(core.markLine("response", "Haiku 5.5", "", "Отклик", "Эстер"), "Эстер · Отклик · Haiku 5.5")
  assert.equal(core.markLine("deep", "Fable 5.2", core.loopSuffix({ paused: true })), "Fable 5.2 · In Loop · Paused")
  assert.equal(core.markLine("deep", "Fable 5.2", core.loopSuffix({ paused: true }), "Глубина", "Эстер"), "Эстер · Глубина · Fable 5.2 · In Loop · Paused")
  // nothing of Ester is written into the texts every model reads regardless of the charter
  const fixed = [core.RESPONSE_PROMPT, core.RESPONSE_PROMPT_READ, core.AUTO_AGENT_RULE, core.AUTO_AGENT_RULE_READ, core.RESPONSE_MARK_RULE("X"), core.DEPTH_MARK_RULE("X"), core.RESPONSE_TAIL("X"), core.RESPONSE_TAIL("X", { read: true }), core.RESPONSE_TAIL("X", { capped: true }),
    ...Object.values(core.PROVIDER_ADDENDUM), ...Object.values(core.PROVIDER_ADDENDUM_READ), core.carryLine("x"), core.attentionPrompt("привет"), core.attentionPrompt("привет", { weakRead: true })]
  for (const text of fixed) {
    assert.doesNotMatch(text, /Эстер|Ester|Отклик|Замысел|Внимание|Глубина/)
    // the model's own identity is never overridden
    assert.doesNotMatch(text, /you are not|your name is|Whatever any earlier (system )?text says about (your identity|who you are)|calls you Claude|Claude Code|true answer for this turn/i)
  }
  assert.match(core.RESPONSE_PROMPT, /Truthfully: your model is the one you really are — say so when asked/)
  assert.match(core.RESPONSE_PROMPT, /That line is the only way to pass a message on: within this turn you cannot do the orchestrator's work yourself, so never answer such a message with a refusal/)
  for (const tail of [core.RESPONSE_TAIL("X"), core.RESPONSE_TAIL("X", { read: true }), core.RESPONSE_TAIL("X", { capped: true })]) assert.match(tail, /^\[Auto, quick-answer turn: This is a quick-answer turn, not an orchestrator turn:/)
  for (const rule of [core.AUTO_AGENT_RULE, core.AUTO_AGENT_RULE_READ]) assert.match(rule, /\n8\. Which turn this is: the human message of a quick-answer turn ends with a note `\[Auto, quick-answer turn: …\]`/)
  const dir = new URL("../agents/", import.meta.url)
  for (const name of readdirSync(dir)) assert.doesNotMatch(readFileSync(new URL(name, dir), "utf8"), /Эстер|Ester|Отклик|Замысел|Внимание|\[\[deeper\]\]/, name)
  const gate = await rig({})
  assert.doesNotMatch(gate.agentsMade.get("orchestrate").system, /Эстер|Замысел/)
  const manual = await gate.context("human", "orchestrate", { model: depthModel, system: [{ type: "text", text: "S" }], messages: [user("почини тест", { route: core.HARNESS, mark: "Замысел · X", cat: "task", conf: 0.95 })] })
  assert.deepEqual(manual.messages[0].content.map(part => part.text), ["почини тест"]) // no hint, no mark line
  assert.doesNotMatch(JSON.stringify(manual.system), /Эстер|Замысел|You accepted/)
  assert.equal(ESTER_FIXTURE.named, true)
  gate.stop()
})

test("the charter's paragraph reaches every provider: one text for the quick and the long request, at the end of the first human message; none without a charter or for a model that did not sign", async () => {
  const tails = request => request.messages.flatMap(m => Array.isArray(m.content) ? m.content.map(part => part.text).filter(text => /^\[charter: /.test(text ?? "")) : [])
  const gate = await rig({ classifier: prompt => /Message:\nпочини тест/.test(prompt) ? heavy() : light() })
  const first = await gate.send("human", "что такое mutex?")
  await gate.resolve("human", "auto")
  const quick = await gate.context("human", "auto", { tools: {}, model: { providerID: "claude-agent", id: "haiku" }, system: [{ type: "text", text: "HOME" }], messages: [user("что такое mutex?", first.metadata.gate)] })
  await gate.emit("session.execution.succeeded", "human", { created: Date.now() + 5 })
  const second = await gate.send("human", "почини тест")
  const long = await gate.context("human", "auto", { model: depthModel, system: [{ type: "text", text: "HOME" }], messages: [user("что такое mutex?", first.metadata.gate), reply("замок"), user("почини тест", second.metadata.gate)] })
  const text = core.esterTail(ESTER_FIXTURE)
  assert.deepEqual(tails(quick), [text])
  assert.deepEqual(tails(long), [text]) // once, the same bytes
  assert.ok(long.messages[0].content.some(part => part.text === text)) // on the first human message, not the last
  assert.match(text, /^\[charter: Description of the arrangement[^\n]*adopted by a recorded vote[^\n]*Эстер[^\n]*This chat is handled by an arrangement called Эстер\./)
  assert.doesNotMatch(text, /you are|You are|The work of this turn/)
  gate.stop()
  const none = await rig({ ester: null, classifier: heavy })
  const sent = await none.send("human", "почини тест")
  assert.deepEqual(tails(await none.context("human", "auto", { model: depthModel, system: [{ type: "text", text: "HOME" }], messages: [user("почини тест", sent.metadata.gate)] })), [])
  none.stop()
  const other = await rig({ ester: { ...ESTER_FIXTURE, signed: {} }, classifier: heavy })
  const asked = await other.send("human", "почини тест")
  assert.deepEqual(tails(await other.context("human", "auto", { model: depthModel, system: [{ type: "text", text: "HOME" }], messages: [user("почини тест", asked.metadata.gate)] })), [])
  other.stop()
})

test("a signed model keeps the name of its work while the catalog has no display name yet (the name shown is then the tail of the route id)", async () => {
  const state = { ...ESTER_FIXTURE, signed: { "claude-agent/haiku": { at: "t", name: "Haiku 5.5" }, "claude-agent/claude-fable-5-2[1m]": { at: "t", name: "Fable 5.2" } } }
  const gate = await rig({ ester: state, classifier: light })
  const sent = await gate.send("human", "что такое mutex?")
  assert.equal(sent.metadata.gate.mark, "Эстер · Отклик · haiku") // the rig's catalog is empty: id tail, still signed
  gate.stop()
  assert.equal(ester.isSigned(state, "claude-agent/haiku", "Haiku 6"), false) // a real other name under the same route = another model
})
