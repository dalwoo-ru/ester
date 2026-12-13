import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { rig, RESPONSE_MODEL } from "./gate-rig.mjs"

// Regression (manual trial 2026-12-12): a session created without an agent (desktop app, TUI, `opencode run` with no
// --agent) has `agent` and `model` EMPTY and runs the config defaults. The gate read the empty agent as a hand-picked
// one → every message `pass / manual-agent`, no decision at all.
const agentless = () => ({ human: {} })

test("agent-less session + GATE_DEFAULT_AGENT=auto: the gate decides (weak / strong), label present", async () => {
  const verdicts = { "что такое mutex?": "d=l rw=0 c=0.95", "докажи теорему Ферма для n=3": "d=h rw=0 c=0.9", "исправь баг в auth.ts": "d=h rw=1 c=0.95" }
  const gate = await rig({ sessions: agentless(), defaultAgent: "auto", classifier: prompt => Object.entries(verdicts).find(([text]) => prompt.includes(text))?.[1] ?? "d=h rw=1 c=0.9" })
  const routes = []
  for (const text of Object.keys(verdicts)) routes.push((await gate.turn("human", text)).event.metadata.gate.route)
  assert.deepEqual(routes, ["direct", "deep", "deep"])
  const rows = gate.decisions()
  assert.deepEqual(rows.map(row => row.agent), ["auto", "auto", "auto"])
  assert.deepEqual(rows.map(row => row.agentDefault), [true, true, true]) // the session stays agent-less: nothing is pinned
  assert.deepEqual(gate.session("human"), {})
  assert.equal(gate.ledger().filter(row => row.at === "pass").length, 0)
  gate.stop()
})

test("agent-less session: the weak turn leaves no agent and no model on the session (trial bug B: restore wrote a durable model the desktop could not resolve)", async () => {
  const gate = await rig({ sessions: agentless(), defaultAgent: "auto" })
  const { during, after } = await gate.turn("human", "что такое mutex?")
  assert.deepEqual(during.requestModel, RESPONSE_MODEL)
  assert.deepEqual(after, {})
  assert.deepEqual(gate.calls.switchAgent, [])
  assert.deepEqual(gate.calls.switchModel, [])
  gate.stop()
})

test("default agent unknown: the message passes untouched as `default-agent-unknown`, no classifier call", async () => {
  const gate = await rig({ sessions: agentless() })
  const event = await gate.send("human", "что такое mutex?")
  assert.equal(event.metadata, undefined)
  assert.deepEqual(gate.ledger().map(row => row.reason), ["default-agent-unknown"])
  assert.equal(gate.calls.generate.length, 0)
  assert.deepEqual(gate.calls.switchAgent, [])
  gate.stop()
})

test("default agent is learned from the first request of an agent-less session and survives a restart", async () => {
  const gate = await rig({ sessions: agentless() })
  await gate.send("human", "что такое mutex?")            // passes: default unknown
  await gate.context("human", "auto")             // the server ran it on the default agent
  assert.deepEqual(JSON.parse(readFileSync(join(gate.dir, "default-agent.json"), "utf8")), { agent: "auto" })
  const event = await gate.send("human", "что такое семафор?")
  assert.equal(event.metadata.gate.route, "direct")
  gate.stop()
  const again = await rig({ sessions: { other: {} }, dir: gate.dir })
  assert.equal((await again.send("other", "что такое mutex?")).metadata.gate.route, "direct")
  again.stop()
})

test("a default agent other than `auto` stays out of the gate; child and picked sessions teach nothing", async () => {
  const gate = await rig({ sessions: { human: {}, child: { parentID: "human" }, talk: { agent: "chat" } }, defaultAgent: "build" })
  await gate.send("human", "что такое mutex?")
  assert.deepEqual(gate.ledger(), []) // gate fully off: not even a ledger row
  gate.stop()
  const blank = await rig({ sessions: { human: {}, child: { parentID: "human" }, talk: { agent: "chat" } } })
  await blank.send("child", "что такое mutex?"); await blank.context("child", "builder-beta")
  await blank.send("talk", "что такое mutex?"); await blank.context("talk", "chat")
  await blank.context("human", "auto")            // not seen agent-less by the prompt hook yet
  assert.equal(existsSync(join(blank.dir, "default-agent.json")), false)
  assert.deepEqual(blank.ledger(), [])
  blank.stop()
})
