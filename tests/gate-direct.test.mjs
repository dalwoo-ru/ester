import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { test } from "node:test"
import { rig, core, sleep, DEPTH, DEPTH_DEFAULT, RESPONSE_MODEL, ESTER_FIXTURE } from "./gate-rig.mjs"

// Weak route WITHOUT a session switch (c25 gate-UX, desktop trial 2026-12-12): the session stays on `auto` + its model;
// one request is overridden to a weak model of the same provider. No switchAgent / switchModel → no timeline line,
// nothing to restore, the picker never changes.
const roles = readFileSync(new URL("../plugins/roles.ts", import.meta.url), "utf8")
const orchestrator = readFileSync(new URL("../agents/orchestrate.md", import.meta.url), "utf8")
const gateSource = readFileSync(new URL("../plugins/gate.ts", import.meta.url), "utf8")
const hang = (_, signal) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))))
const noSwitch = gate => { assert.deepEqual(gate.calls.switchAgent, []); assert.deepEqual(gate.calls.switchModel, []) }

test("agent `auto` = the `orchestrate` agent under another id + rule 5, made by the plugin (one prompt file); roles.ts gives it the orchestrator role and the weak-turn context", async () => {
  assert.deepEqual(readdirSync(new URL("../agents/", import.meta.url)).sort(), ["builder.md", "orchestrate.md", "probe.md"]) // no auto.md, no orchestrator.md
  assert.match(orchestrator.split("---")[1], /mode: primary/)
  const gate = await rig({})
  const [made, base] = [gate.agentsMade.get("auto"), gate.agentsMade.get("orchestrate")]
  assert.equal(made.system, `${base.system}${core.AUTO_AGENT_RULE}\n`) // same prompt, + the authorship rule (never on `orchestrate`)
  assert.deepEqual([made.mode, made.hidden, made.permissions, made.request], ["primary", false, base.permissions, base.request]) // same rights
  assert.doesNotMatch(base.system, /Authorship mark/)
  gate.stop()
  // live order (2.5.1): the transform runs before the agent files are loaded → the plugin reads agents/orchestrate.md itself
  const early = await rig({})
  early.agentsMade.clear()
  early.agentsMade.set("auto", { id: "auto", permissions: [{ action: "*", resource: "*", effect: "allow" }] })
  await early.retransform()
  const file = core.agentFile(orchestrator)
  assert.equal(early.agentsMade.get("auto").system, `${file.system.replace(/\s+$/, "")}\n${core.AUTO_AGENT_RULE}\n`)
  assert.deepEqual(early.agentsMade.get("auto").permissions.map(row => `${row.action} ${row.resource} ${row.effect}`),
    ["* * allow", "shell * deny", "execute * deny", "skill * deny", "skill context-mode-* deny", "skill tinyfish-* deny", "context-mode_* * deny", "tinyfish_* * deny"])
  early.stop()
  assert.match(roles, /isOrchestratorAgent = \(agent: string \| undefined\) => agent === ORCHESTRATOR_AGENT \|\| agent === AUTO_AGENT/)
  assert.match(roles, /if \(event\.agent === AUTO_AGENT && gateResponseTurn\(event\.sessionID\)\) \{\n\s+\/\/ c25 gatekeeper weak turn: no role block/)
  assert.match(roles, /__harnessRoutePaused = \(route, quotaGroup\) => \{[\s\S]{0,200}pauseFor\(route, state\.pauses\(\), quotaGroup \? `quota:\$\{quotaGroup\}` : quotaKey\(route\)\)/)
})

test("weak turn: zero agent/model switches, session ref untouched, request goes to the weak model with no tools — success, failure, interrupt", async () => {
  for (const sessions of [{ human: { agent: "auto" } }, { human: { agent: "auto", model: { ...DEPTH } } }]) {
    for (const end of ["succeeded", "failed", "interrupted"]) {
      const gate = await rig({ sessions })
      const before = JSON.stringify(gate.session("human"))
      const { event, during, after } = await gate.turn("human", "что такое mutex?", { end })
      assert.equal(event.prompt.text, "что такое mutex?") // no tag on a weak turn
      assert.equal(event.metadata.gate.route, "direct")
      assert.deepEqual(during.requestModel, RESPONSE_MODEL)
      assert.deepEqual(during.tools, [])
      assert.match(during.system, /you have NO tools/)
      assert.doesNotMatch(during.system, /HOME AGENT PROMPT/)
      assert.equal(JSON.stringify(after), before, "session agent + model + variant exactly as before") // regression B
      noSwitch(gate)
      assert.deepEqual(gate.decisions()[0].actions, ["weak"])
      const response = gate.ledger().filter(row => row.at === "override")
      assert.deepEqual(response.map(row => [row.role, row.from, row.model]), [["response", "claude-agent/claude-fable-5-2[1m]", "claude-agent/haiku"]])
      assert.equal(gate.ledger().find(item => item.at === "outcome").end, end)
      assert.equal(gate.ledger().some(row => row.at === "restore"), false)
      // the turn is over: the next request of the session is a normal strong one
      assert.deepEqual((await gate.resolve("human", "auto")).model, sessions.human.model ?? DEPTH_DEFAULT)
      assert.deepEqual(Object.keys((await gate.context("human", "auto", { tools: { read: {} } })).tools), ["read"])
      gate.stop()
    }
  }
})

test("light → hard → light → work → light: only the weak requests are overridden, never a switch", async () => {
  const verdicts = { "что такое mutex?": "d=l rw=0 c=0.95", "объясни CAP-теорему на примере": "d=h rw=0 c=0.9", "переведи idempotent": "d=l rw=0 c=0.9",
    "исправь тест в runner/tests/test_run.py": "d=m rw=1 c=0.9", "сколько будет 17*23?": "d=l rw=0 c=0.99" }
  const gate = await rig({ classifier: prompt => verdicts[prompt.split("Message:\n")[1]] })
  const seen = []
  for (const text of Object.keys(verdicts)) {
    const { event, during } = await gate.turn("human", text)
    seen.push([event.metadata.gate.route, during.requestModel.id, during.tools.length])
  }
  // a hard question and a work order are the same thing to the gate: one orchestrator request, same tools, no tag
  assert.deepEqual(seen, [["direct", "haiku", 0], ["deep", DEPTH.id, 2], ["direct", "haiku", 0], ["deep", DEPTH.id, 2], ["direct", "haiku", 0]])
  assert.deepEqual(gate.decisions().map(row => row.role), ["response", "deep", "response", "deep", "response"])
  noSwitch(gate)
  gate.stop()
})

test("only the primary request of `auto` is overridden: title / child / other agents keep their model", async () => {
  const gate = await rig({})
  await gate.send("human", "что такое mutex?")
  assert.equal((await gate.resolve("human", "title", { kind: "title", model: { providerID: "opencode", id: "x" } })).model.id, "x")
  assert.equal((await gate.resolve("human", "builder-beta")).model.id, DEPTH_DEFAULT.id)
  assert.deepEqual((await gate.resolve("human", "auto")).model, RESPONSE_MODEL)
  gate.stop()
})

test("S8/S10: a message admitted into a running weak turn ends the override; a light message into a busy strong turn is never weak", async () => {
  const gate = await rig({ classifier: prompt => /mutex/.test(prompt) ? "d=l rw=0 c=0.95" : "d=m rw=1 c=0.9" })
  await gate.send("human", "что такое mutex?")
  await gate.emit("session.execution.started", "human")
  assert.deepEqual((await gate.resolve("human", "auto")).model, RESPONSE_MODEL)
  const queued = await gate.send("human", "исправь тест в runner/tests/test_run.py") // busy → hard rule, no classifier wait
  assert.equal(queued.metadata.gate.route, "deep")
  assert.equal((await gate.resolve("human", "auto")).model.id, DEPTH_DEFAULT.id)
  const steer = await gate.send("human", "что такое mutex?", { delivery: "steer" })
  assert.deepEqual([steer.metadata.gate.route, steer.metadata.gate.source], ["deep", "rule:busy"])
  assert.equal((await gate.resolve("human", "auto")).model.id, DEPTH_DEFAULT.id)
  await gate.emit("session.execution.succeeded", "human")
  assert.equal((await gate.send("human", "что такое mutex?")).metadata.gate.route, "direct") // idle again
  noSwitch(gate)
  gate.stop()
})

test("stale terminal event of the previous turn does not end a weak turn admitted after it", async () => {
  const gate = await rig({})
  await gate.send("human", "что такое mutex?")
  await gate.emit("session.execution.succeeded", "human", { created: Date.now() - 1000 })
  assert.deepEqual((await gate.resolve("human", "auto")).model, RESPONSE_MODEL)
  await gate.emit("session.execution.succeeded", "human", { created: Date.now() + 5 })
  assert.equal((await gate.resolve("human", "auto")).model.id, DEPTH_DEFAULT.id)
  gate.stop()
})

test("the picker decides nothing on `auto`: a model with no sign-in, the model a new session arrives with, a hand pick → session put back, gate on, ledger `rehome` + cause", async () => {
  const luna = { providerID: "openai", id: "gpt-6-luna", variant: "default" }, sonnet = { providerID: "claude-agent", id: "sonnet", variant: "default" }
  const hello = () => "k=q d=e rw=0 c=0.99"
  const HOME = "claude-agent/claude-fable-5-2[1m]"
  const rehomes = gate => gate.ledger().filter(row => row.at === "rehome").map(row => [row.from, row.model, row.cause])
  // 1. no credentials for the model's provider (the 401 "Missing bearer or basic authentication" of the trial), even mid-session
  const dead = await rig({ classifier: hello, noCreds: ["openai"], sessions: { human: { agent: "auto", model: { ...luna } } } })
  const first = await dead.turn("human", "привет")
  assert.equal(first.event.metadata.gate.route, "direct")
  assert.equal(first.event.metadata.gate.mark.split(" · ").at(-2), "Отклик")
  assert.deepEqual(first.during.requestModel, RESPONSE_MODEL)
  assert.deepEqual(rehomes(dead), [["openai/gpt-6-luna", HOME, "no-credentials: openai"]])
  dead.stop()
  // 2. fresh session, usable model, nothing said yet, no switch item = the app's remembered default
  const fresh = await rig({ classifier: hello, items: { human: [] }, sessions: { human: { agent: "auto", model: { ...sonnet } } } })
  assert.equal((await fresh.turn("human", "привет")).event.metadata.gate.route, "direct")
  assert.deepEqual(rehomes(fresh), [["claude-agent/sonnet", HOME, "initial-model"]])
  fresh.stop()
  // 3. the human picked a usable model inside the session (trial: Sonnet, then Haiku → the orchestrator prompt ran on them
  // with the gate off and described Auto wrongly) → same: put back, the gate classifies, the strong turn runs on home
  const meant = await rig({ classifier: () => "k=t d=h rw=1 c=0.9", sessions: { human: { agent: "auto", model: { ...sonnet } } } })
  const turn = await meant.turn("human", "исправь тест в runner/tests/test_run.py")
  assert.equal(turn.event.metadata.gate.route, "deep")
  assert.deepEqual(turn.during.requestModel, DEPTH_DEFAULT)
  assert.deepEqual(rehomes(meant), [["claude-agent/sonnet", HOME, "picked"]])
  assert.deepEqual(meant.ledger().filter(row => row.at === "pass"), [])
  meant.stop()
})

test("picker entry `Auto` (pin): the `auto` agent's model is a catalog entry no request goes to — resolved per request to the explore / orchestrator row; any pick → back on the pin", async () => {
  const PIN = { providerID: "claude-agent", id: "auto" }, row = { providerID: "claude-agent", id: "fable" }
  const verdict = prompt => /mutex/.test(prompt) ? "k=q d=e rw=0 c=0.95" : "k=t d=h rw=1 c=0.9"
  const gate = await rig({ classifier: verdict, agentModel: PIN, defaultModel: PIN, roles: { orchestrator: row } })
  // session with no model (the server offers the pin), then a session that carries the pin itself: weak → strong → weak
  for (const own of [undefined, { ...PIN, variant: "default" }]) {
    if (own) gate.session("human").model = own
    assert.deepEqual((await gate.turn("human", "что такое mutex?")).during.requestModel, RESPONSE_MODEL)
    assert.deepEqual((await gate.turn("human", "исправь тест в runner/tests/test_run.py")).during.requestModel, row)
    assert.deepEqual((await gate.turn("human", "что такое mutex?")).during.requestModel, RESPONSE_MODEL)
    assert.deepEqual(gate.session("human").model, own)
  }
  noSwitch(gate)
  // compaction / generate requests of `auto` never go to the pin either; picked on another primary it means the orchestrator row
  assert.deepEqual((await gate.resolve("human", "auto", { kind: "compaction", model: PIN })).model, row)
  assert.deepEqual((await gate.resolve("human", "orchestrate", { kind: "primary", model: PIN })).model, row)
  assert.deepEqual((await gate.resolve("human", "orchestrate", { kind: "primary", model: RESPONSE_MODEL })).model, RESPONSE_MODEL)
  // a hand pick — even of the orchestrator's own model — goes back to the pin: one switch, the picker shows Auto again
  for (const [picked, key] of [[{ providerID: "claude-agent", id: "sonnet", variant: "default" }, "claude-agent/sonnet"], [{ ...row, variant: "default" }, "claude-agent/fable"]]) {
    gate.session("human").model = picked
    assert.deepEqual((await gate.turn("human", "исправь тест в runner/tests/test_run.py")).during.requestModel, row)
    assert.deepEqual(gate.session("human").model, PIN)
    assert.deepEqual(gate.ledger().filter(r => r.at === "rehome").at(-1).from, key)
  }
  assert.deepEqual(gate.ledger().filter(r => r.at === "rehome").map(r => [r.model, r.cause]), [["claude-agent/auto", "picked"], ["claude-agent/auto", "picked"]])
  assert.deepEqual(gate.calls.switchModel.map(call => call.model), [PIN, PIN])
  gate.stop()
  // weak row on another provider: no per-request route → one switch to it, lazy restore back to the pin
  const far = await rig({ classifier: verdict, agentModel: PIN, defaultModel: PIN, roles: { orchestrator: row, explore: { providerID: "openai", id: "gpt-6.1-terra" } }, sessions: { human: { agent: "auto", model: { ...PIN } } } })
  await far.turn("human", "что такое mutex?")
  await far.turn("human", "исправь тест в runner/tests/test_run.py")
  assert.deepEqual(far.calls.switchModel.map(call => `${call.model.providerID}/${call.model.id}`), ["openai/gpt-6.1-terra", "claude-agent/auto"])
  far.stop()
  // same with a session that has no model of its own: the restore puts the picker entry back, not the orchestrator's model
  const bare = await rig({ classifier: verdict, agentModel: PIN, defaultModel: PIN, roles: { orchestrator: row, explore: { providerID: "openai", id: "gpt-6.1-terra" } } })
  await bare.turn("human", "что такое mutex?")
  await bare.turn("human", "исправь тест в runner/tests/test_run.py")
  assert.deepEqual(bare.calls.switchModel.map(call => `${call.model.providerID}/${call.model.id}`), ["openai/gpt-6.1-terra", "claude-agent/auto"])
  assert.deepEqual(bare.ledger().filter(r => r.at === "rehome"), [])
  bare.stop()
})

test("other primaries: the gate is fully off there (no label, no classifier call, no ledger row, the picked model is used)", async () => {
  const picked = { providerID: "github-copilot", id: "auto", variant: "default" }
  const gate = await rig({ sessions: { human: { agent: "auto" }, other: { agent: "orchestrate", model: picked } } })
  assert.equal((await gate.send("other", "что такое mutex?")).metadata, undefined)
  assert.deepEqual((await gate.resolve("other", "orchestrate")).model, picked)
  assert.deepEqual(gate.session("other").model, picked)
  assert.equal(gate.calls.generate.length, 0)
  assert.deepEqual(gate.ledger(), [])
  noSwitch(gate)
  gate.stop()
})


test("Q2(a): `Loop watchdog:` with the classifier hanging → harness at once, strong request", async () => {
  const gate = await rig({ classifier: hang })
  for (const text of ["Loop watchdog: cycle 25 idle, continue", "Loop watchdog: что такое mutex?"]) {
    const started = Date.now()
    const { event, during } = await gate.turn("human", text)
    assert.ok(Date.now() - started < 200, text)
    assert.equal(event.metadata.gate.route, "deep", text)
    assert.equal(during.requestModel.id, DEPTH_DEFAULT.id, text)
  }
  assert.equal(gate.calls.generate.length, 0)
  noSwitch(gate)
  gate.stop()
})

test("no weak route (pick absent / paused) → harness, message still admitted", async () => {
  for (const options of [{ pausedRoutes: ["claude-agent/haiku"] }, { roles: { explore: "claude-agent/haiku" }, pausedRoutes: ["claude-agent/haiku"] }]) {
    const gate = await rig(options)
    const { event, during } = await gate.turn("human", "что такое mutex?")
    assert.equal(event.metadata.gate.route, "deep")
    assert.equal(during.requestModel.id, DEPTH_DEFAULT.id)
    const [row] = gate.decisions()
    assert.deepEqual([row.decided, row.route, row.note], ["direct", "deep", "no-weak-route"])
    noSwitch(gate)
    gate.stop()
  }
})

test("weak model = the `explore` Roles row; the builder slots are never a gate target; how a role's model is reached", async () => {
  assert.doesNotMatch(roles + gateSource, /__harnessBuilderPick|__harnessWeakRoute/)
  const row = { providerID: "claude-agent", id: "sonnet" }
  const gate = await rig({ roles: { explore: row } })
  assert.deepEqual((await gate.turn("human", "что такое mutex?")).during.requestModel, row) // same provider → override, no switch
  assert.deepEqual([gate.decisions()[0].role, gate.decisions()[0].target, gate.decisions()[0].how], ["response", "claude-agent/sonnet", "override"])
  gate.roles.explore = { providerID: "claude-agent", id: "haiku" } // the Roles page changed the row: next message, no restart
  await sleep(10)
  noSwitch(gate)
  gate.stop()
  const home = "claude-agent/fable"
  assert.equal(core.reach({ target: "claude-agent/haiku", current: null, home }), "override")
  assert.equal(core.reach({ target: "claude-agent/fable#high", current: null, home }), "home")
  assert.equal(core.reach({ target: "openai/gpt-6.1-terra", current: null, home }), "switch")
  assert.equal(core.reach({ target: "openai/gpt-6.1-terra", current: "openai/gpt-6.1-terra", home }), "stay")
  assert.equal(core.reach({ target: undefined, current: null, home }), null)
})

const TERRA = { providerID: "openai", id: "gpt-6.1-terra" }
test("pick on another provider (Terra): ONE model switch, lazy restore — a switch only when the route class changes, never the agent", async () => {
  const verdict = prompt => /mutex|семафор|2\+2/.test(prompt) ? "d=l rw=0 c=0.95" : "d=m rw=1 c=0.9"
  for (const [sessions, back] of [[{ human: { agent: "auto" } }, DEPTH_DEFAULT], [{ human: {} }, DEPTH_DEFAULT], [{ human: { agent: "auto", model: { ...DEPTH } } }, DEPTH]]) {
    const gate = await rig({ sessions, defaultAgent: "auto", roles: { explore: { providerID: "openai", id: "gpt-6.1-terra" } }, classifier: verdict })
    const first = await gate.turn("human", "что такое mutex?")
    assert.deepEqual(first.during.model, TERRA)
    assert.deepEqual(first.during.requestModel, TERRA)
    assert.deepEqual(first.during.tools, [])
    assert.match(first.during.system, /you have NO tools/)
    assert.deepEqual(first.after.model, TERRA) // lazy: stays on the weak model after the reply
    const second = await gate.turn("human", "что такое семафор?")
    assert.deepEqual(gate.decisions()[1].actions, ["weak"]) // already on the pick: zero switches
    assert.deepEqual(second.during.tools, [])
    assert.equal(gate.calls.switchModel.length, 1)
    const third = await gate.turn("human", "исправь тест в runner/tests/test_run.py")
    assert.equal(third.event.metadata.gate.route, "deep")
    assert.deepEqual(third.during.model, back) // exactly the ref the session had (variant included), else the home model
    assert.deepEqual(third.during.tools, ["read", "subagent"])
    assert.deepEqual(gate.calls.switchModel.map(call => call.model), [TERRA, back])
    assert.deepEqual(gate.calls.switchAgent, [])
    assert.equal(gate.session("human").agent, sessions.human.agent)
    assert.equal((await gate.turn("human", "объясни ещё раз про тест в runner")).event.metadata.gate.route, "deep")
    assert.equal(gate.calls.switchModel.length, 2) // harness → harness: nothing
    gate.stop()
  }
})

test("lazy restore survives a restart; a hand pick made while the session sits on the weak model is put back on home like any other pick", async () => {
  const verdict = prompt => /mutex/.test(prompt) ? "d=l rw=0 c=0.95" : "d=m rw=1 c=0.9"
  const first = await rig({ roles: { explore: { providerID: "openai", id: "gpt-6.1-terra" } }, classifier: verdict })
  await first.turn("human", "что такое mutex?")
  first.stop()
  const sessions = { human: { agent: "auto", model: { ...TERRA } } }
  const second = await rig({ dir: first.dir, sessions, roles: { explore: { providerID: "openai", id: "gpt-6.1-terra" } }, classifier: verdict })
  const event = await second.send("human", "исправь тест в runner/tests/test_run.py")
  assert.equal(event.metadata.gate.route, "deep") // owned.json: not read as a manual pick
  assert.deepEqual(second.session("human").model, DEPTH_DEFAULT)
  await second.emit("session.execution.succeeded", "human")
  await second.turn("human", "что такое mutex?")
  const picked = { providerID: "github-copilot", id: "auto", variant: "default" }
  second.session("human").model = picked
  assert.equal((await second.send("human", "исправь тест в runner/tests/test_run.py")).metadata.gate.route, "deep")
  assert.deepEqual(second.session("human").model, DEPTH_DEFAULT)
  assert.deepEqual(second.ledger().filter(row => row.at === "rehome").map(row => [row.from, row.cause]), [["github-copilot/auto", "picked"]])
  second.stop()
  // without the record a session on Terra is a pick like any other: back on home
  const third = await rig({ sessions, roles: { explore: { providerID: "openai", id: "gpt-6.1-terra" } }, classifier: verdict })
  assert.equal((await third.send("human", "исправь тест в runner/tests/test_run.py")).metadata.gate.route, "deep")
  assert.deepEqual(third.calls.switchModel.map(call => call.model), [DEPTH_DEFAULT])
  third.stop()
})

test("switch failing → harness on the session's own model, message still admitted", async () => {
  const gate = await rig({ roles: { explore: { providerID: "openai", id: "gpt-6.1-terra" } }, switchModelFails: true })
  const { event, during } = await gate.turn("human", "что такое mutex?")
  assert.equal(event.metadata.gate.route, "deep")
  assert.deepEqual(during.tools, ["read", "subagent"])
  assert.match(gate.decisions()[0].note, /^switch-failed/)
  gate.stop()
})

test("a session with no model of its own: the request after an overridden weak turn is put back on the home model", async () => {
  const gate = await rig({ classifier: prompt => /mutex/.test(prompt) ? "d=l rw=0 c=0.95" : "d=m rw=1 c=0.9" })
  await gate.turn("human", "что такое mutex?")
  await gate.send("human", "исправь тест в runner/tests/test_run.py")
  // the server offers the model of the last answer (the weak one) as the base — seen live on 2.5.1
  assert.deepEqual((await gate.resolve("human", "auto", { model: RESPONSE_MODEL })).model, DEPTH_DEFAULT)
  // a session with its own model, a child session and other agents are left alone
  gate.session("human").model = { ...DEPTH }
  assert.deepEqual((await gate.resolve("human", "auto", { model: RESPONSE_MODEL })).model, RESPONSE_MODEL)
  assert.deepEqual((await gate.resolve("human", "builder-beta", { model: RESPONSE_MODEL })).model, RESPONSE_MODEL)
  gate.stop()
})

test("S5: context hook strips reasoning parts, tools and the home prompt for a weak request only", async () => {
  const make = () => ({ tools: { read: {}, subagent: {} }, system: [{ type: "text", text: "HOME", metadata: { experimental: { instructions: [{ key: "core/date", text: "Today: X" }, { key: "role", text: "ROLE" }] } } }, { type: "text", text: "more" }], messages: [
    { role: "assistant", content: [{ type: "reasoning", text: "…" }, { type: "text", text: "a" }, { type: "tool-call", name: "subagent" }] },
    { role: "assistant", content: [{ type: "reasoning", text: "only" }] },
    { role: "user", content: "plain" }] })
  const gate = await rig({})
  const depth = await gate.context("human", "auto", make())
  assert.equal(depth.messages.length, 3)
  assert.deepEqual(Object.keys(depth.tools), ["read", "subagent"])
  assert.equal(depth.system.length, 2)
  await gate.send("human", "что такое mutex?")
  await gate.resolve("human", "auto")
  const response = await gate.context("human", "auto", make())
  assert.deepEqual(response.messages.map(m => Array.isArray(m.content) ? m.content.map(p => p.type) : m.content), [["text", "tool-call"], ["text", "text", "text"]]) // the message, the charter note, the weak rule
  // providers that ignore the hook's `system` (claude-agent) still get the weak rule: it ends the human message of this request
  assert.deepEqual(response.messages.at(-1).content.map(p => p.text), ["plain", core.esterTail(ESTER_FIXTURE), core.RESPONSE_TAIL("Эстер · Отклик · haiku")])
  assert.deepEqual(response.tools, {})
  assert.equal(response.system.length, 1)
  assert.equal(response.system[0].text, `${core.esterBlock(ESTER_FIXTURE, "response")}\n\n${core.responsePrompt("claude-agent")}\n\n${core.RESPONSE_MARK_RULE("Эстер · Отклик · haiku")}\n\nToday: X`)
  assert.equal(globalThis.__gateRole("human"), "weak")
  await gate.emit("session.execution.succeeded", "human", { created: Date.now() + 5 })
  assert.equal(globalThis.__gateRole("human"), undefined)
  gate.stop()
})

// ---------- role model: 4 primaries, Settings → Roles rows ----------
test("gate acts on `auto` only: orchestrator / build / plan / subagent sessions get no hook effect and no ledger row", async () => {
  const sessions = { o: { agent: "orchestrate" }, b: { agent: "build" }, p: { agent: "plan" }, child: { agent: "builder", parentID: "o" } }
  const gate = await rig({ sessions, defaultAgent: "auto" })
  for (const [id, agent] of [["o", "orchestrate"], ["b", "build"], ["p", "plan"], ["child", "builder"]]) {
    const event = await gate.send(id, "что такое mutex?")
    assert.equal(event.metadata, undefined)
    assert.equal(event.prompt.text, "что такое mutex?")
    assert.deepEqual((await gate.resolve(id, agent, { model: RESPONSE_MODEL })).model, RESPONSE_MODEL)
    const context = await gate.context(id, agent, { tools: { read: {} } })
    assert.deepEqual([Object.keys(context.tools), context.system[0].text], [["read"], "HOME AGENT PROMPT"])
    await gate.commands.get("strong").execute({ sessionID: id, prompt: { text: "ещё раз" } })
  }
  assert.deepEqual(gate.ledger(), [])
  assert.deepEqual(gate.misroutes(), [])
  assert.deepEqual([gate.calls.generate.length, gate.calls.prompts.length], [0, 0])
  noSwitch(gate)
  gate.stop()
})

test("Roles row `orchestrator` and the manual primary `orchestrate` are independent, both directions", async () => {
  const work = () => "k=t d=e rw=1 c=0.9"
  const row = { providerID: "claude-agent", id: "opus" }, picked = { providerID: "claude-agent", id: "sonnet" }
  const gate = await rig({ classifier: work, roles: { orchestrator: row }, sessions: { human: { agent: "auto" }, manual: { agent: "orchestrate", model: { ...picked } } } })
  // row → `auto` only: the manual session keeps the model picked in the picker, no hook effect at all
  assert.equal((await gate.send("manual", "исправь тест в runner/tests/test_run.py")).metadata, undefined)
  assert.deepEqual((await gate.resolve("manual", "orchestrate", { model: picked })).model, picked)
  assert.deepEqual((await gate.turn("human", "исправь тест в runner/tests/test_run.py")).during.requestModel, row)
  // manual pick → nothing of `auto`: the row is read, never written; the next `auto` turn is still on the row's model
  gate.session("manual").model = { ...DEPTH }
  await gate.send("manual", "ещё раз")
  assert.deepEqual((await gate.turn("human", "почини ещё один тест в runner")).during.requestModel, row)
  assert.deepEqual(gate.session("manual").model, DEPTH)
  assert.ok(gate.ledger().every(line => line.sessionID !== "manual"))
  noSwitch(gate)
  gate.stop()
})

test("Roles row `orchestrator` = the strong model behind `auto`: same provider → per-request, other provider → one switch; a change applies without restart", async () => {
  const work = () => "d=m rw=1 c=0.9"
  const row = { providerID: "claude-agent", id: "opus" }
  const gate = await rig({ classifier: work, roles: { "orchestrator": row, gatekeeper: undefined } })
  const first = await gate.turn("human", "исправь тест в runner/tests/test_run.py")
  assert.deepEqual(first.during.requestModel, row) // session has no model: the request is put on the row's model
  noSwitch(gate)
  gate.session("human").model = { ...DEPTH } // the base model picked by hand: the row still decides (base = the pin, resolved per request)
  assert.deepEqual((await gate.turn("human", "исправь тест в runner/tests/test_run.py")).during.requestModel, row)
  noSwitch(gate)
  gate.stop()
  // no row / row without a model → the agent's model, else the server default (fallback)
  const bare = await rig({ classifier: work, roles: { "orchestrator": undefined } })
  assert.deepEqual((await bare.turn("human", "исправь тест в runner/tests/test_run.py")).during.requestModel, DEPTH_DEFAULT)
  bare.stop()
  // other provider: no per-request override exists → the session is put on home once, and follows a later change of the row
  const far = await rig({ classifier: work, roles: { "orchestrator": { providerID: "openai", id: "gpt-6.1-sol", variant: "high" } } })
  await far.turn("human", "исправь тест в runner/tests/test_run.py")
  await far.turn("human", "объясни ещё раз про тест в runner")
  assert.deepEqual(far.calls.switchModel.map(call => call.model), [{ providerID: "openai", id: "gpt-6.1-sol", variant: "high" }])
  assert.equal(far.decisions().length, 2) // its own switch is not read as a manual pick
  far.stop()
})

test("Roles row `gatekeeper` = classifier model, DEFAULTS.models stay behind it as the fallback; GATE_MODELS overrides both", async () => {
  const gate = await rig({ roles: { gatekeeper: { providerID: "openai", id: "gpt-6-luna", variant: "none" } } })
  await gate.send("human", "что такое mutex?")
  assert.deepEqual(gate.calls.generate[0].model, { providerID: "openai", id: "gpt-6-luna", variant: "none" })
  gate.stop()
  const failing = await rig({ roles: { gatekeeper: { providerID: "openai", id: "gpt-6-luna" } }, pausedRoutes: ["openai/gpt-6-luna", "quota:chatgpt"] })
  await failing.send("human", "что такое mutex?")
  assert.equal(`${failing.calls.generate[0].model.providerID}/${failing.calls.generate[0].model.id}`, core.DEFAULTS.models[0].split("#")[0])
  failing.stop()
  const none = await rig({})
  await none.send("human", "что такое mutex?")
  assert.equal(`${none.calls.generate[0].model.providerID}/${none.calls.generate[0].model.id}`, core.DEFAULTS.models[0].split("#")[0])
  none.stop()
  const explicit = await rig({ roles: { gatekeeper: { providerID: "openai", id: "gpt-6-luna" } }, models: ["opencode-go/iceman-contributor-free"] })
  await explicit.send("human", "что такое mutex?")
  assert.equal(explicit.calls.generate[0].model.id, "iceman-contributor-free")
  explicit.stop()
})

test("picker entry Auto follows the orchestrator row's provider: one switch to that provider's `auto`, never to the concrete model; back the same way", async () => {
  const verdict = "k=t d=h rw=1 c=0.95"
  const CLAUDE = { providerID: "claude-agent", id: "auto" }, GO = { providerID: "opencode-go", id: "auto" }
  const ember = { providerID: "opencode-go", id: "ember" }, fable = { providerID: "claude-agent", id: "fable" }
  const catalog = [CLAUDE, GO, ember, fable].map(model => ({ ...model, name: model.id === "auto" ? "Auto" : model.id }))
  const key = call => `${call.model.providerID}/${call.model.id}`
  // row moved claude → opencode-go under a session pinned to the Claude entry
  const moved = await rig({ classifier: verdict, agentModel: CLAUDE, defaultModel: CLAUDE, catalog, roles: { orchestrator: ember }, sessions: { human: { agent: "auto", model: { ...CLAUDE } } } })
  await moved.turn("human", "исправь тест в runner/tests/test_run.py")
  await moved.turn("human", "и ещё поправь runner/run.py")
  assert.deepEqual(moved.calls.switchModel.map(key), ["opencode-go/auto"])
  assert.deepEqual(moved.ledger().filter(r => r.at === "pin").map(r => [r.from, r.model]), [["claude-agent/auto", "opencode-go/auto"]])
  assert.deepEqual(moved.ledger().filter(r => r.at === "rehome" || r.at === "home"), [])
  assert.deepEqual((await moved.resolve("human", "auto", { kind: "primary", model: GO })).model, ember)
  moved.stop()
  // a session with no model of its own (it would run on the agent's Claude entry) → same single switch
  const bare = await rig({ classifier: verdict, agentModel: CLAUDE, defaultModel: CLAUDE, catalog, roles: { orchestrator: ember } })
  await bare.turn("human", "исправь тест в runner/tests/test_run.py")
  assert.deepEqual(bare.calls.switchModel.map(key), ["opencode-go/auto"])
  bare.stop()
  // row back on Claude under a session that sits on the opencode-go entry → back to the Claude entry
  const back = await rig({ classifier: verdict, agentModel: CLAUDE, defaultModel: CLAUDE, catalog, roles: { orchestrator: fable }, sessions: { human: { agent: "auto", model: { ...GO } } } })
  await back.turn("human", "исправь тест в runner/tests/test_run.py")
  assert.deepEqual(back.calls.switchModel.map(key), ["claude-agent/auto"])
  assert.deepEqual(back.ledger().filter(r => r.at === "rehome"), [])
  back.stop()
  // a provider with no `auto` entry in the catalog: as before, the session goes to the row's model
  const none = await rig({ classifier: verdict, agentModel: CLAUDE, defaultModel: CLAUDE, catalog: catalog.filter(m => m !== catalog[1]), roles: { orchestrator: ember } })
  await none.turn("human", "исправь тест в runner/tests/test_run.py")
  assert.deepEqual(none.calls.switchModel.map(key), ["opencode-go/ember"])
  none.stop()
})

test("another primary with the picker entry Auto: same provider → the orchestrator row per request; another provider → one switch to the row's model; no gate, no mark", async () => {
  const CLAUDE = { providerID: "claude-agent", id: "auto" }, GO = { providerID: "opencode-go", id: "auto" }, fable = { providerID: "claude-agent", id: "fable" }
  for (const agent of ["orchestrate", "build", "plan"]) {
    const gate = await rig({ agentModel: CLAUDE, defaultModel: CLAUDE, roles: { orchestrator: fable }, sessions: { same: { agent, model: { ...CLAUDE } }, far: { agent, model: { ...GO } } } })
    await gate.turn("same", "что такое mutex?")
    await gate.turn("far", "что такое mutex?")
    assert.deepEqual((await gate.resolve("same", agent, { kind: "primary", model: CLAUDE })).model, fable)
    assert.deepEqual(gate.calls.switchModel.map(call => [call.sessionID, `${call.model.providerID}/${call.model.id}`]), [["far", "claude-agent/fable"]])
    assert.deepEqual(gate.ledger().filter(r => r.at === "auto-pick").map(r => [r.agent, r.from, r.model]), [[agent, "opencode-go/auto", "claude-agent/fable"]])
    assert.deepEqual(gate.decisions().filter(r => r.route !== "pass"), [])
    gate.stop()
  }
})

test("picker entry Auto is listed in ONE provider group: the orchestrator row's; the row moves → the catalog is reloaded and the entry moves", async () => {
  const CLAUDE = { providerID: "claude-agent", id: "auto" }, ember = { providerID: "opencode-go", id: "ember" }, fable = { providerID: "claude-agent", id: "fable" }
  const catalog = [CLAUDE, { providerID: "opencode-go", id: "auto" }, { providerID: "commandcode", id: "auto" }, ember, fable].map(model => ({ ...model, name: model.id }))
  const autos = gate => gate.shown().filter(key => key.endsWith("/auto"))
  const gate = await rig({ classifier: () => "k=t d=h rw=1 c=0.95", agentModel: CLAUDE, defaultModel: CLAUDE, catalog, roles: { orchestrator: fable } })
  await gate.turn("human", "исправь тест в runner/tests/test_run.py")
  assert.deepEqual(autos(gate), ["claude-agent/auto"])
  assert.equal(gate.calls.reload, 1)
  assert.deepEqual(gate.calls.switchModel, [])
  gate.roles.orchestrator = ember
  await sleep(3100) // the rows are re-read every 3 s
  await gate.turn("human", "исправь тест в runner/tests/test_run.py")
  assert.deepEqual(autos(gate), ["opencode-go/auto"])
  assert.equal(gate.calls.reload, 2)
  assert.deepEqual(gate.calls.switchModel.map(call => `${call.model.providerID}/${call.model.id}`), ["opencode-go/auto"])
  assert.deepEqual(gate.ledger().filter(r => r.at === "auto-entry").map(r => r.provider), ["claude-agent", "opencode-go"])
  gate.stop()
  // no `auto` entry on the row's provider → nothing is removed
  const none = await rig({ agentModel: CLAUDE, defaultModel: CLAUDE, catalog: catalog.filter(m => !(m.providerID === "opencode-go" && m.id === "auto")), roles: { orchestrator: ember } })
  await none.turn("human", "исправь тест в runner/tests/test_run.py")
  assert.deepEqual(autos(none), ["claude-agent/auto", "commandcode/auto"])
  none.stop()
})

test("GATE_WEAK_READ: a question answered by reading a project file → weak with the read-only tools; a write verb → strong whatever the classifier says; off → today's behaviour", async () => {
  const ask = "что делает функция parseVerdict в файле plugins/gate-core.mjs?"
  const gate = await rig({ weakRead: true, classifier: () => "k=q d=e rw=r c=0.95", roles: { explore: { providerID: "claude-agent", id: "haiku" } } })
  assert.equal(gate.agentsMade.get("auto").system.endsWith(`${core.AUTO_AGENT_RULE_READ}\n`), true)
  const tools = () => ({ read: {}, grep: {}, edit: {}, shell: {}, subagent: {} })
  const read = await gate.turn("human", ask, { tools: tools() })
  assert.equal(gate.decisions().at(-1).route, core.RESPONSE)
  assert.deepEqual(read.during.tools, ["read", "grep"]) // edit, shell, subagent are gone
  assert.match(read.during.system, /read-only tools \(read, grep, glob, list\)/)
  assert.deepEqual(gate.ledger().filter(r => r.at === "weak-tools").map(r => r.tools), [["read", "grep"]])
  for (const text of ["поправь опечатку в README.md", "добавь флаг --dry-run в runner/bench.py", "запусти тесты", "fix the typo in the readme"]) {
    const turn = await gate.turn("human", text, { tools: tools() })
    assert.equal(gate.decisions().at(-1).route, core.HARNESS, text)
    assert.deepEqual(turn.during.tools, ["read", "grep", "edit", "shell", "subagent"], text) // strong request: tool list untouched
  }
  gate.stop()
  const off = await rig({ classifier: () => "k=q d=e rw=r c=0.95", roles: { explore: { providerID: "claude-agent", id: "haiku" } } })
  assert.equal(off.agentsMade.get("auto").system.endsWith(`${core.AUTO_AGENT_RULE}\n`), true)
  await off.turn("human", "сколько будет 6*7?")
  assert.equal(off.decisions().at(-1).route, core.HARNESS) // `r` without the flag = needs files = strong
  off.stop()
  const plain = await rig({ roles: { explore: { providerID: "claude-agent", id: "haiku" } } })
  assert.deepEqual((await plain.turn("human", "сколько будет 6*7?")).during.tools, []) // off: a weak turn has no tools
  assert.equal(globalThis.__gateWeakTools, undefined)
  plain.stop()
})

test("GATE_WEAK_READ step cap: after `weakSteps` requests the weak turn loses its tools, is told to hand over, and is escalated when it ends (cause weak-cap)", async () => {
  const gate = await rig({ weakRead: true, weakSteps: 3, classifier: () => "k=q d=e rw=r c=0.95", roles: { explore: { providerID: "claude-agent", id: "haiku" } }, history: [{ type: "assistant", content: [{ type: "text", text: "вот что я нашёл…" }] }] })
  await gate.send("human", "где определён switchModel?")
  await gate.emit("session.execution.started", "human")
  await gate.resolve("human", "auto")
  const step = () => gate.context("human", "auto", { tools: { read: {}, glob: {}, shell: {} }, messages: [{ role: "user", content: "где определён switchModel?" }] })
  for (let i = 0; i < 3; i++) assert.deepEqual(Object.keys((await step()).tools), ["read", "glob"])
  const last = await step()
  assert.deepEqual(Object.keys(last.tools), [])
  assert.match(last.messages.at(-1).content.at(-1).text, /tool-call limit of this turn is reached/)
  await gate.emit("session.execution.succeeded", "human")
  await sleep(30)
  assert.deepEqual(gate.ledger().filter(r => r.at === "weak-cap").map(r => r.steps), [3])
  assert.deepEqual(gate.ledger().filter(r => r.at === "escalate").map(r => r.cause), ["weak-cap"]) // the reply was NOT the hand-over line
  assert.deepEqual(gate.calls.prompts.map(call => [call.text, call.metadata.gateOverride]), [["где определён switchModel?", "strong"]])
  gate.stop()
})

test("greeting → weak with NO classifier call; classifier timeout on a short plain question → weak (fallback:timeout-weak), on a work order → strong", async () => {
  let asked = 0
  const gate = await rig({ classifier: () => { asked++; return "k=u d=h rw=1 c=0.9" }, roles: { explore: { providerID: "claude-agent", id: "haiku" } } })
  const hi = await gate.turn("human", "Привет!")
  assert.deepEqual([gate.decisions().at(-1).route, gate.decisions().at(-1).source, asked], [core.RESPONSE, "rule:trivial", 0])
  assert.equal(hi.during.requestModel.id, "haiku")
  gate.stop()
  const slow = await rig({ classifier: hang, roles: { explore: { providerID: "claude-agent", id: "haiku" } } })
  await slow.turn("human", "что такое mutex?")
  assert.deepEqual([slow.decisions().at(-1).route, slow.decisions().at(-1).source], [core.RESPONSE, "fallback:timeout-weak"])
  await slow.turn("human", "поправь опечатку в README.md")
  assert.equal(slow.decisions().at(-1).route, core.HARNESS)
  assert.match(slow.decisions().at(-1).source, /^fallback:/)
  slow.stop()
})
