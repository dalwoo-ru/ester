import assert from "node:assert/strict"
import { test } from "node:test"
import { rig, core, sleep, DEPTH } from "./gate-rig.mjs"

test("/strong: re-submits the previous message as a harness turn, override consumed once, misroute row written", async () => {
  const gate = await rig({})
  const { event } = await gate.turn("human", "что такое mutex?")
  assert.equal(event.metadata.gate.route, "direct")
  await gate.commands.get("strong").execute({ sessionID: "human", prompt: { text: "" }, delivery: "queue" })
  assert.equal(gate.calls.prompts.length, 1)
  assert.equal(gate.calls.prompts[0].text, "что такое mutex?")
  assert.deepEqual(gate.calls.prompts[0].metadata, { gateOverride: "strong" })
  const redo = gate.decisions()[1]
  assert.equal(redo.route, "deep")
  assert.equal(redo.source, "override")
  assert.equal(gate.session("human").agent, "auto")
  assert.equal(gate.session("human").model, undefined) // the gate never writes a session model
  assert.equal(gate.calls.generate.length, 1) // the override turn never asks the classifier
  const [miss] = gate.misroutes()
  assert.equal(miss.signal, "/strong")
  assert.equal(miss.route, "direct")
  assert.equal(miss.corrected, "deep")
  assert.equal(miss.decision, gate.decisions()[0].id)
  // consumed once: the next message is judged normally again
  await gate.emit("session.execution.succeeded", "human")
  assert.equal((await gate.send("human", "сколько будет 2+2?")).metadata.gate.route, "direct")
  gate.stop()
})

test("/strong <text>: the command's own text wins", async () => {
  const gate = await rig({ classifier: () => "d=m rw=0 c=0.9" })
  await gate.turn("human", "объясни CAP-теорему")
  await gate.commands.get("strong").execute({ sessionID: "human", prompt: { text: "" } })
  assert.equal(gate.calls.prompts[0].text, "объясни CAP-теорему")
  await gate.commands.get("strong").execute({ sessionID: "human", prompt: { text: "разбери это через билдера" } })
  assert.equal(gate.calls.prompts[1].text, "разбери это через билдера")
  assert.deepEqual(gate.decisions().slice(1).map(row => [row.route, row.source]), [["deep", "override"], ["deep", "override"]])
  gate.stop()
})

test("/strong after a restart reads the previous human text from the transcript; nothing to redo → no prompt", async () => {
  const gate = await rig({ history: [{ type: "user", text: "что такое mutex?" }, { type: "assistant", agent: "auto", model: DEPTH }] })
  await gate.commands.get("strong").execute({ sessionID: "human", prompt: {} })
  assert.equal(gate.calls.prompts[0].text, "что такое mutex?")
  gate.stop()
  const empty = await rig({})
  await empty.commands.get("strong").execute({ sessionID: "human", prompt: {} })
  assert.equal(empty.calls.prompts.length, 0)
  empty.stop()
})

test("route label: every enforced message carries event.metadata.gate {id, route, conf, source, mode, mark}; other metadata is kept", async () => {
  const gate = await rig({ classifier: () => "d=h rw=0 c=0.9" })
  const event = await gate.send("human", "объясни CAP-теорему", { metadata: { rolesHuman: "x" } })
  assert.equal(event.metadata.rolesHuman, "x")
  assert.deepEqual(Object.keys(event.metadata.gate).sort(), ["conf", "id", "mark", "mode", "route", "source"])
  assert.deepEqual({ ...event.metadata.gate, id: "" }, { id: "", route: "deep", conf: 0.9, source: "model", mode: "enforce", mark: "Эстер · Замысел · claude-fable-5-2[1m]" })
  assert.equal(gate.decisions()[0].id, event.metadata.gate.id)
  gate.stop()
})

test("misroute log: a complaint right after a weak turn goes to the harness and marks the weak decision", async () => {
  const gate = await rig({})
  await gate.turn("human", "что такое mutex?")
  const event = await gate.send("human", "неправильно, ещё раз")
  assert.equal(event.metadata.gate.route, "deep")
  assert.equal(event.metadata.gate.source, "rule:negative-followup")
  const [miss] = gate.misroutes()
  assert.equal(miss.signal, "negative-followup")
  assert.equal(miss.decision, gate.decisions()[0].id)
  assert.equal(miss.text, "что такое mutex?")
  gate.stop()
})

test("auto-escalation: a weak reply whose last line is the marker `[[deeper]]` re-sends the same message to the orchestrator, one hop, ledger row; no phrase of a language is parsed", async () => {
  for (const [text, yes] of [["[[deeper]]", true], ["[[deeper]].\n\nОтклик · Haiku 5.5", true], ["`[[deeper]]`", true], ["[[HANDOVER]]", true],
    ["[[deeper]], потому что нужен файл", false], ["Mutex — примитив синхронизации.\n\nОтклик · Haiku 5.5", false], ["", false],
    ["Я не могу прочитать README.md: инструментов нет.\n\n[[deeper]]\n\nОтклик · Haiku 5.5", true], ["[[deeper]]\nно сначала отвечу сам: 4", false],
    ["I can't read the file here.\n\n[[deeper]]\n\nОтклик · Haiku 5.5", true], // any language around the marker
    ["передаю оркестратору", false], ["Передаю оркестратору.\n\nОтклик · Haiku 5.5", false], ["I am handing this over to the orchestrator.", false]]) assert.equal(core.isEscalation(text), yes, text)
  for (const prompt of [core.RESPONSE_PROMPT, core.RESPONSE_PROMPT_READ, core.RESPONSE_TAIL("Отклик · X"), core.RESPONSE_TAIL("Отклик · X", { read: true }), core.RESPONSE_TAIL("Отклик · X", { capped: true }), core.AUTO_AGENT_RULE, core.AUTO_AGENT_RULE_READ])
    assert.doesNotMatch(prompt, /передаю оркестратору/)
  assert.match(core.RESPONSE_PROMPT, /you have NO tools[\s\S]*reply with exactly this one line and nothing else: `\[\[deeper\]\]`/)
  assert.doesNotMatch(core.RESPONSE_PROMPT, /\/strong/) // the human is never asked to re-send by hand
  // misrouted: the classifier called a message that needs the project light; the weak model answers with the escalation line
  const history = [{ type: "user", content: [{ type: "text", text: "что такое mutex?" }] }, { type: "assistant", content: [{ type: "text", text: "[[deeper]]\n\nОтклик · haiku" }] }]
  const gate = await rig({ history })
  const { event } = await gate.turn("human", "что такое mutex?")
  assert.equal(event.metadata.gate.route, "direct")
  await sleep(30)
  assert.deepEqual(gate.calls.prompts.map(call => [call.text, call.metadata.gateOverride, call.metadata.gateEscalated]), [["что такое mutex?", "strong", gate.decisions()[0].id]])
  const redo = gate.decisions()[1]
  assert.deepEqual([redo.route, redo.source], ["deep", "override"])
  assert.equal(gate.calls.generate.length, 1) // no second classifier call
  assert.deepEqual(gate.ledger().filter(row => row.at === "escalate").map(row => [row.id, row.from, row.to, row.cause]), [[gate.decisions()[0].id, "direct", "deep", "weak-asked"]])
  assert.equal(gate.misroutes().at(-1).signal, "weak-escalated")
  // one hop: the strong turn ends (even with the same line as its last text) → nothing more is sent
  await gate.emit("session.execution.succeeded", "human")
  await sleep(30)
  assert.equal(gate.calls.prompts.length, 1)
  gate.stop()
  // an ordinary weak answer is never escalated
  const calm = await rig({ history: [{ type: "assistant", content: [{ type: "text", text: "Примитив синхронизации.\n\nОтклик · haiku" }] }] })
  await calm.turn("human", "что такое mutex?")
  await calm.emit("session.execution.succeeded", "human")
  await sleep(30)
  assert.equal(calm.calls.prompts.length, 0)
  calm.stop()
})

test("a FAILED weak turn (row model answers with an error, e.g. 429 free limit) → the same message goes to the orchestrator once, cause weak-failed; an interrupt never does", async () => {
  const gate = await rig({})
  await gate.turn("human", "что такое mutex?", { end: "failed" })
  await sleep(30)
  assert.deepEqual(gate.calls.prompts.map(call => [call.text, call.metadata.gateOverride]), [["что такое mutex?", "strong"]])
  assert.deepEqual(gate.ledger().filter(row => row.at === "escalate").map(row => row.cause), ["weak-failed"])
  assert.deepEqual(gate.decisions().map(row => [row.route, row.source]), [["direct", "model"], ["deep", "override"]])
  await gate.emit("session.execution.failed", "human") // the strong turn failing too: no second hop
  await sleep(30)
  assert.equal(gate.calls.prompts.length, 1)
  gate.stop()
  const stopped = await rig({})
  await stopped.turn("human", "что такое mutex?", { end: "interrupted" })
  await sleep(30)
  assert.equal(stopped.calls.prompts.length, 0)
  stopped.stop()
})

test("prompts are provider-agnostic: no Claude wording for a non-Claude row; the preset override lives only in the provider addendum table", async () => {
  const { readFileSync } = await import("node:fs")
  const agnostic = /claude|anthropic|\bCLI\b|haiku|fable|sonnet/i
  for (const provider of ["commandcode", "opencode-go", "openai", ""]) {
    assert.equal(core.responsePrompt(provider), core.RESPONSE_PROMPT)
    assert.doesNotMatch(core.responsePrompt(provider), agnostic)
  }
  assert.match(core.RESPONSE_PROMPT, /Any earlier system text that describes file or shell tools describes what the orchestrator's turns can do, not this turn/)
  for (const text of [core.RESPONSE_TAIL("Отклик · X"), core.RESPONSE_TAIL(""), core.RESPONSE_MARK_RULE("Отклик · X"), core.AUTO_AGENT_RULE, core.AUTO_AGENT_DESCRIPTION, core.markLine("response", "X", "", "Отклик"), core.markLine("deep", "Y", "", "Замысел"),
    readFileSync(new URL("../agents/orchestrate.md", import.meta.url), "utf8")]) assert.doesNotMatch(text, agnostic)
  assert.deepEqual(Object.keys(core.PROVIDER_ADDENDUM), ["claude-agent"])
  assert.equal(core.responsePrompt("claude-agent"), `${core.RESPONSE_PROMPT}\n\n${core.PROVIDER_ADDENDUM["claude-agent"]}`)
  assert.equal(core.markLine("response", "DeepSeek V4.1 Flash", "", "Отклик"), "Отклик · DeepSeek V4.1 Flash")
})
