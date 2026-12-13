import assert from "node:assert/strict"
import { test } from "node:test"
import { rig, core, sleep } from "./gate-rig.mjs"

// Authorship mark (human decision 2026-12-12): each finished reply on `auto` ends with one line `<Role> · <Model>`.
// A model that takes part in the arrangement signs with the arrangement before the part: `<Arrangement> · <Role> · <Model>`.
// The model writes it (prompt); the plugin makes what MODELS see exact — see gate-core `markMessages`.
const user = (text, mark, extra) => ({ role: "user", content: [{ type: "text", text }], metadata: mark === undefined ? extra : { gate: { route: "x", ...(mark ? { mark } : {}) } } })
const reply = (...parts) => ({ role: "assistant", content: parts.map(part => typeof part === "string" ? { type: "text", text: part } : part) })
const texts = messages => messages.filter(m => m.role === "assistant").map(m => m.content.at(-1).text ?? m.content.at(-1).type)
const E = "Эстер · Отклик · Haiku 4.5", O = "Эстер · Замысел · Fable 5.2"

test("mark line: one per finished reply, after everything else (after STATUS: too), from the label of the human message", () => {
  const messages = [user("что такое mutex?", E), reply("Мьютекс — это замок."),
    user("почини тест", O), reply({ type: "tool-call", name: "subagent" }), { role: "tool", content: [{ type: "tool-result" }] },
    user("<background-result>", undefined, { source: "subagent" }), reply("Тест починен.\n\nSTATUS: done"),
    { role: "system", content: [{ type: "text", text: "notice" }] }, user("а семафор?", E)]
  assert.equal(core.markMessages(messages), 2)
  assert.deepEqual(texts(messages), [`Мьютекс — это замок.\n\n${E}`, "tool-call", `Тест починен.\n\nSTATUS: done\n\n${O}`])
})

test("cache prefix: the same stored history gives the same bytes in every later request; the running reply is never touched", () => {
  const history = () => [user("q1", E), reply("a1"), user("q2", O), reply("a2\n\nSTATUS: done")]
  const first = [...history(), user("q3", E)]
  const later = [...history(), user("q3", E), reply("a3"), user("q4", O), reply("part", { type: "tool-call", name: "read" }), { role: "tool", content: [] }]
  core.markMessages(first); core.markMessages(later)
  assert.equal(JSON.stringify(later.slice(0, first.length)), JSON.stringify(first)) // a longer request only appends
  assert.deepEqual(later.at(-2).content.map(part => part.text ?? part.type), ["part", "tool-call"]) // mid-turn: untouched
  const again = JSON.parse(JSON.stringify(first))
  core.markMessages(again)
  assert.equal(JSON.stringify(again), JSON.stringify(first)) // idempotent
  const stored = history()[1], part = stored.content[0]
  core.markMessages([user("q1", E), stored, user("q2", O)])
  assert.deepEqual([part.text, stored.content[0].text], ["a1", `a1\n\n${E}`]) // the part object is replaced, never mutated
})

test("echo / imitation: a mark-looking line the model wrote is dropped, exactly one true mark stays", () => {
  const messages = [
    user("q", E), reply(`ответ\n\n${E}`),                       // wrote its own line correctly
    user("q", E), reply(`ответ\n${O}`),                           // weak model imitating the orchestrator
    user("q", O), reply(`итог\n\nSTATUS: done\n\n${O}\n${O}`),  // doubled
    user("q", O), reply("Замысел · GPT-9\nитог\nОтклик · x"), // wrong name, wrong place
    user("q", null), reply(`без метки\n${E}`),                    // labelled message without a mark (old session): strip only
    user("q", undefined, undefined), reply(`gate off\n${O}`),     // human message the gate did not label: strip only
    user("end", E)]
  assert.equal(core.markMessages(messages), 4)
  assert.deepEqual(texts(messages), [`ответ\n\n${E}`, `ответ\n\n${E}`, `итог\n\nSTATUS: done\n\n${O}`, `итог\n\n${O}`, "без метки", "gate off"])
  for (const text of texts(messages)) assert.ok(text.split("\n").filter(line => core.MARK.test(line)).length <= 1)
  // ordinary prose is not a mark
  assert.equal(core.stripMarks("Отклик · the docs first\nuse Отклик · mode — ok"), "use Отклик · mode — ok")
  assert.equal(core.stripMarks("we explore · options\n- Orchestrator: Fable"), "we explore · options\n- Orchestrator: Fable")
})

test("plugin: the label of every enforced message carries the mark (role + catalog name of the model that answers)", async () => {
  const catalog = [{ providerID: "claude-agent", id: "haiku", name: "Haiku 4.5", limit: { context: 150000 } }, { providerID: "claude-agent", id: "claude-fable-5-2[1m]", name: "Fable 5.2", limit: { context: 300000 } },
    { providerID: "openai", id: "gpt-6.1-terra", name: "Terra", limit: { context: 628000, input: 500000 } }]
  const verdict = prompt => /mutex/.test(prompt) ? "d=e rw=0 c=0.95" : "d=h rw=0 c=0.95"
  const gate = await rig({ catalog, classifier: verdict })
  const light = await gate.send("human", "что такое mutex?")
  assert.equal(light.metadata.gate.mark, E)
  await gate.resolve("human", "auto")
  const context = await gate.context("human", "auto", { messages: [user("раньше", O), reply("сделано\n\nSTATUS: done"), user("что такое mutex?", E)] })
  assert.match(context.system[0].text, /End your reply with this exact line, once, as the very last line: `Эстер · Отклик · Haiku 4\.5`/)
  assert.equal(context.messages[1].content[0].text, `сделано\n\nSTATUS: done\n\n${O}`)
  await gate.emit("session.execution.succeeded", "human")
  const hard = await gate.send("human", "докажи теорему")
  assert.equal(hard.metadata.gate.mark, O)
  // strong request: marks added to history, system and tools untouched
  const depth = await gate.context("human", "auto", { tools: { read: {} }, model: { providerID: "claude-agent", id: "claude-fable-5-2[1m]" }, messages: [user("что такое mutex?", E), reply("замок"), user("докажи теорему", O)] })
  assert.deepEqual([depth.messages[1].content[0].text, depth.system[0].text, Object.keys(depth.tools)], [`замок\n\n${E}`, "HOME AGENT PROMPT", ["read"]])
  assert.ok(depth.system.at(-1).text.startsWith(core.DEPTH_MARK_RULE(O))) // the exact line, named after the model of THIS request
  gate.stop()
  // the Roles row decides the name: another explore model → another mark
  const terra = await rig({ catalog, roles: { explore: { providerID: "openai", id: "gpt-6.1-terra" } } })
  assert.equal((await terra.send("human", "что такое mutex?")).metadata.gate.mark, "Эстер · Отклик · Terra")
  terra.stop()
  // other agents: nothing is marked, nothing is stripped
  const off = await rig({ sessions: { human: { agent: "orchestrate" } } })
  const plain = await off.context("human", "orchestrator", { messages: [user("q", E), reply(`a\n${O}`), user("q2", E)] })
  assert.equal(plain.messages[1].content[0].text, `a\n${O}`)
  off.stop()
})

test("strong context cap: ONE compaction request when the last request reached the cap, none below it, none while it is pending", async () => {
  const answer = tokens => ({ type: "assistant", tokens: { input: 1000, output: 500, reasoning: 0, cache: { read: tokens, write: 0 } } })
  const gate = await rig({ ctxCap: 250000, classifier: () => "d=h rw=0 c=0.9" })
  gate.history.push(answer(100000))
  await gate.turn("human", "вопрос 1"); await sleep(20)
  assert.deepEqual(gate.calls.compact, [])
  gate.history.push(answer(249000)) // 249000 + 1000 + 500 ≥ cap
  await gate.turn("human", "вопрос 2"); await sleep(20)
  assert.deepEqual(gate.calls.compact, [{ sessionID: "human" }])
  await gate.turn("human", "вопрос 3"); await sleep(20) // compaction not done yet: not asked again
  assert.equal(gate.calls.compact.length, 1)
  gate.history.push(answer(30000)) // after the compaction the context is small again
  await gate.turn("human", "вопрос 4"); await sleep(20)
  gate.history.push(answer(260000))
  await gate.turn("human", "вопрос 5"); await sleep(20)
  assert.equal(gate.calls.compact.length, 2)
  assert.deepEqual(gate.ledger().filter(row => row.at === "compact").map(row => [row.tokens, row.cap]), [[250500, 250000], [261500, 250000]])
  gate.stop()
  const off = await rig({ ctxCap: 0, history: [answer(900000)] })
  await off.turn("human", "что такое mutex?"); await sleep(20)
  assert.deepEqual(off.calls.compact, [])
  off.stop()
})

test("weak window: a history that does not fit the weak model's window goes strong (`weak-window`), a bigger window takes it", async () => {
  const catalog = [{ providerID: "claude-agent", id: "haiku", name: "Haiku", limit: { context: 150000 } }, { providerID: "claude-agent", id: "sonnet", name: "Sonnet", limit: { context: 300000 } }]
  const answer = { type: "assistant", tokens: { input: 140000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }
  const gate = await rig({ catalog, history: [answer], ctxCap: 0 })
  assert.equal((await gate.turn("human", "что такое mutex?")).event.metadata.gate.route, "direct") // size unknown before the first turn ends
  await sleep(20)
  const second = await gate.turn("human", "а семафор?")
  assert.deepEqual([second.event.metadata.gate.route, gate.decisions()[1].note, second.event.metadata.gate.mark], ["deep", "weak-window", "Эстер · Замысел · claude-fable-5-2[1m]"])
  gate.roles.explore = { providerID: "claude-agent", id: "sonnet" }
  await sleep(3100)
  assert.equal((await gate.turn("human", "а монитор?")).event.metadata.gate.route, "direct")
  gate.stop()
  assert.equal(core.fitsResponse({ size: 127500, window: 150000 }), true)
  assert.equal(core.fitsResponse({ size: 127501, window: 150000 }), false)
  assert.equal(core.fitsResponse({ size: 0, window: 150000 }) && core.fitsResponse({ size: 9e6 }), true)
})

test("gate hint: advisory category line on the human message of strong turns only; pure function of the stored label", () => {
  const user = (text, gate) => ({ role: "user", content: [{ type: "text", text }], ...(gate ? { metadata: { gate } } : {}) })
  const make = () => [
    user("что такое mutex?", { route: core.RESPONSE, cat: "question", conf: 0.99 }),
    { role: "assistant", content: [{ type: "text", text: "примитив" }] },
    user("почини тест", { route: core.HARNESS, cat: "task", conf: 0.95 }),
    user("а что если…", { route: core.HARNESS, cat: "proposal", conf: 0.85 }),
    user("Loop watchdog: ping", { route: core.HARNESS, conf: 1 }), // rule-routed: no classifier call → no category → no hint
    user("без метки"),
  ]
  const [first, second] = [make(), make()]
  assert.equal(core.hintMessages(first), 2)
  core.hintMessages(second)
  assert.deepEqual(first, second) // same stored data → same bytes (cache prefix)
  const tails = first.map(message => message.role === "user" ? message.content.at(-1).text : null)
  assert.deepEqual(tails, ["что такое mutex?", null, "[gate: task conf=hi]", "[gate: proposal conf=lo]", "Loop watchdog: ping", "без метки"])
  assert.equal(first[2].content[0].text, "почини тест") // the human's text itself is untouched
})
