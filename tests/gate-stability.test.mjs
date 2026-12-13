import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { rig, core, sleep } from "./gate-rig.mjs"

// Stability review (scratchpad/reports/c25-stability-review.md): defects found by reading + live repro on an isolated
// server; each test fails on the code before the fix.
const HAIKU = "claude-agent/haiku", FABLE = "claude-agent/claude-fable-5-2[1m]"

test("two copies of the plugin in one server (one per project folder): roles.ts sees the weak turn of EVERY copy, not only of the last one", async () => {
  const first = await rig({ sessions: { one: { agent: "auto" } } })
  await first.send("one", "привет")
  assert.equal(globalThis.__gateRole("one"), "weak")
  const second = await rig({ sessions: { two: { agent: "auto" } } }) // a second folder is opened: its copy sets the same global
  assert.equal(globalThis.__gateRole("one"), "weak") // was undefined → the weak turn ran under the orchestrator's permission rules
  await second.send("two", "привет")
  assert.deepEqual([globalThis.__gateRole("one"), globalThis.__gateRole("two"), globalThis.__gateRole("other")], ["weak", "weak", undefined])
  second.stop() // a stopped copy answers nothing any more; the others still do
  assert.deepEqual([globalThis.__gateRole("one"), globalThis.__gateRole("two")], ["weak", undefined])
  first.stop()
})

test("owned.json is shared by the copies: one copy's save keeps the other copy's entries (lazy restore survives a restart)", async () => {
  const roles = { orchestrator: FABLE, explore: "openai/gpt-6.1-terra" } // weak on another provider → one switch, entry in owned.json
  const first = await rig({ sessions: { one: { agent: "auto" } }, roles })
  const second = await rig({ sessions: { two: { agent: "auto" } }, roles, dir: first.dir })
  await first.turn("one", "привет")
  await second.turn("two", "привет")
  const saved = JSON.parse(readFileSync(join(first.dir, "owned.json"), "utf8"))
  assert.deepEqual(Object.keys(saved).sort(), ["one", "two"]) // was ["two"]: the second copy wrote its own map over the file
  await second.turn("two", "Loop watchdog: ping") // strong → restore → only its own key goes
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(first.dir, "owned.json"), "utf8"))), ["one"])
  first.stop(); second.stop()
})

test("Roles rows are read once at a time: a message that arrives during the first read waits for it (no decision on the empty start value)", async () => {
  const gate = await rig({ sessions: { one: { agent: "auto" }, two: { agent: "auto" } }, roles: { orchestrator: "claude-agent/opus", explore: HAIKU }, listDelay: 60 })
  const [a, b] = await Promise.all([gate.send("one", "Loop watchdog: ping"), gate.send("two", "Loop watchdog: ping")])
  assert.deepEqual(gate.decisions().map(row => row.target), ["claude-agent/opus", "claude-agent/opus"]) // was [opus, the agent's own model]
  assert.equal(a.metadata.gate.mark, b.metadata.gate.mark)
  gate.stop()
})

test("a failed re-send (/strong, escalation) leaves no pending override: the NEXT message is classified as usual", async () => {
  const gate = await rig({ promptFails: true })
  await gate.turn("human", "привет")
  await gate.commands.get("strong").execute({ sessionID: "human", prompt: { text: "" } })
  assert.equal(gate.ledger().filter(row => row.at === "strong.error").length, 1)
  await gate.turn("human", "спасибо")
  assert.deepEqual(gate.decisions().map(row => row.source), ["rule:trivial", "rule:trivial"]) // was [rule:trivial, override]
  gate.stop()
  // escalation: the weak model hands over, the re-send fails
  const hop = await rig({ promptFails: true, history: [{ type: "assistant", content: [{ type: "text", text: core.ESCALATE }] }] })
  await hop.turn("human", "привет"); await sleep(30)
  assert.equal(hop.ledger().filter(row => row.at === "escalate.error").length, 1)
  await hop.turn("human", "спасибо")
  assert.deepEqual(hop.decisions().map(row => row.source), ["rule:trivial", "rule:trivial"])
  hop.stop()
})

test("ledger rows for what used to fail silently: a context / resolve hook error, a lost event stream, a decision overtaken by the next message", async () => {
  const gate = await rig({})
  await gate.send("human", "привет")
  await gate.resolve("human", "auto") // the request is overridden to the weak model
  const boom = new Proxy({}, { ownKeys() { throw new Error("boom") } })
  await gate.context("human", "auto", { tools: boom })
  assert.deepEqual(gate.ledger().filter(row => row.at === "context.error").map(row => [row.sessionID, row.weak, row.error]), [["human", true, "Error: boom"]])
  await gate.hooks.get("experimental.model.resolve")({ sessionID: "human", agent: "auto", kind: "primary", get model() { throw new Error("no model") } })
  assert.equal(gate.ledger().filter(row => row.at === "resolve.error").length, 1)
  gate.stop()
  const lost = await rig({ eventsFail: true }); await sleep(20)
  assert.deepEqual(lost.ledger().filter(row => row.at === "events.end").map(row => row.error), ["Error: event stream lost"])
  lost.stop()
  const stopped = await rig({}); stopped.stop(); await sleep(20)
  assert.equal(stopped.ledger().filter(row => row.at === "events.end").length, 0) // a normal stop is not a loss
  // a second message while the first turn runs: the terminal event is booked on the second decision → the first gets a closing row
  const busy = await rig({})
  await busy.send("human", "привет")
  await busy.emit("session.execution.started", "human")
  await busy.send("human", "спасибо")
  await busy.emit("session.execution.succeeded", "human")
  const [one, two] = busy.decisions()
  assert.deepEqual(busy.ledger().filter(row => row.at === "outcome").map(row => [row.id, row.end, row.by ?? null]), [[one.id, "superseded", two.id], [two.id, "succeeded", null]])
  busy.stop()
})

test("weak request: the stored role instruction of roles.ts (`ROLE: orchestrator`) is not shown to the weak model; a strong request keeps it", async () => {
  const item = () => ({ role: "system", content: [{ type: "text", text: '<context key="role">\nROLE: orchestrator. Rules = agent instructions.\nFrame: one `subagent` call\n</context>' }] })
  const history = () => [{ role: "user", content: [{ type: "text", text: "привет" }] }, { role: "assistant", content: [{ type: "tool", name: "read" }] }, item(), { role: "system", content: [{ type: "text", text: "another notice" }] }]
  const gate = await rig({})
  await gate.send("human", "привет")
  await gate.resolve("human", "auto")
  const response = await gate.context("human", "auto", { messages: history() })
  assert.doesNotMatch(JSON.stringify(response.messages), /ROLE: orchestrator|context key/)
  assert.match(JSON.stringify(response.messages), /another notice/) // other system items stay
  await gate.emit("session.execution.succeeded", "human")
  await gate.send("human", "Loop watchdog: ping")
  const depth = await gate.context("human", "auto", { messages: history() })
  assert.match(JSON.stringify(depth.messages), /ROLE: orchestrator/)
  gate.stop()
})

test("flags nobody set are gone: GATE_AGENT (roles.ts knows `auto` only) and GATE_TAU_W", () => {
  const source = readFileSync(new URL("../plugins/gate.ts", import.meta.url), "utf8")
  assert.doesNotMatch(source, /GATE_AGENT|GATE_TAU_W/)
  assert.equal(core.plan({ mode: "enforce", route: core.RESPONSE, agent: "auto", manual: true }).route, core.RESPONSE) // `manual` is no input of the plan any more
})
