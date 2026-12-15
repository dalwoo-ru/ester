import assert from "node:assert/strict"
import { test } from "node:test"
import { rig, core, sleep } from "./gate-rig.mjs"

// Mark-part regression (live bug 2026-12-14): a reply by the Response-row model
// (Muse Ember 1.1 Free) was signed `Ester · Depth · Muse Ember 1.1 Free · In Loop …`.
// The admission mark stored with the human message was already correct
// (`Ester · Response · Muse Ember 1.1 Free · In Loop …`, gate route `direct`): the
// wrong part came afterwards. Once the quick-answer turn ended, the session model
// stayed switched to the Response model (lazy restore happens only at the next
// human admission), so a synthetic follow-on request ran on that model with no
// weak turn. The context hook's strong branch then hardcoded part `deep` for
// whatever model answered, pushed `Rule 5, your line: Ester · Depth · <model>`
// into its system prompt and `[mark: … Depth …]` tails into the request — and
// the model signed Depth with its own name. The part in a mark must follow the
// role that actually answers: Response model → Response, orchestrator → Depth.

const ESTER = { ok: true, named: true, names: { name: "Ester", attention: "Attention", response: "Response", deep: "Depth" }, paragraph: "This chat is handled by an arrangement called Ester.", signed: "*", everParts: ["Response", "Depth"], charter: "fixture" }
const MUSE = { providerID: "commandcode", id: "meta/muse-ember-1.1:free" }
const SONNET = { providerID: "claude-agent", id: "sonnet" }
const setup = () => rig({
  ester: ESTER,
  roles: { depth: "claude-agent/sonnet", response: "commandcode/meta/muse-ember-1.1:free" },
  catalog: [
    { providerID: "claude-agent", id: "sonnet", name: "Sonnet 5.5" },
    { providerID: "commandcode", id: "meta/muse-ember-1.1:free", name: "Muse Ember 1.1 Free" },
  ],
})
const texts = messages => messages.flatMap(message => (message.content ?? []).map(part => part.text ?? "")).join("\n")

test("answeringRole: the part follows the model/turn that answers, never a hardcoded branch", () => {
  assert.equal(typeof core.answeringRole, "function", "core.answeringRole exists")
  const M = "commandcode/meta/muse-ember-1.1:free", S = "claude-agent/sonnet"
  // an active quick-answer turn signs as Response, whatever the rows say
  assert.equal(core.answeringRole({ turn: { role: "response" }, model: M, response: M, depth: S }), "response")
  // no turn: the Response-row model answers (picked, or left over by the lazy restore) → Response
  assert.equal(core.answeringRole({ model: M, response: M, depth: S }), "response")
  assert.equal(core.answeringRole({ model: `${M}#off`, response: M, depth: S }), "response")
  // the gate-switched weak pick remembered in `owned` → Response even if the row moved since
  assert.equal(core.answeringRole({ model: M, response: "other/model", depth: S, ownedResponse: M }), "response")
  // the orchestrator (Depth-row) model → Depth, even when it is also the Response row's model:
  // with no weak turn and no owned switch, a strong turn on that model is a Depth turn
  assert.equal(core.answeringRole({ model: S, response: M, depth: S }), "deep")
  assert.equal(core.answeringRole({ model: S, response: S, depth: S }), "deep")
  // an unrelated manually picked model on `auto`: the strong branch, as before
  assert.equal(core.answeringRole({ model: "other/model", response: M, depth: S }), "deep")
  assert.equal(core.answeringRole({}), "deep")
})

test("mark text: Response model keeps `Ester · Response ·` (signed, db4ce1b) and the loop suffix verbatim", () => {
  const E = { named: true, names: { name: "Ester", deep: "Depth", response: "Response", attention: "Attention" } }
  const loop = " · In Loop · C31 · Stage 4: Run"
  const role = core.answeringRole({ model: "commandcode/meta/muse-ember-1.1:free", response: "commandcode/meta/muse-ember-1.1:free", depth: "claude-agent/sonnet", ownedResponse: "commandcode/meta/muse-ember-1.1:free" })
  assert.equal(
    core.markLine(role, "Muse Ember 1.1 Free", loop, core.esterPart(E, role), E.names.name),
    `Ester · Response · Muse Ember 1.1 Free${loop}`)
  const deepRole = core.answeringRole({ model: "claude-agent/sonnet", response: "commandcode/meta/muse-ember-1.1:free", depth: "claude-agent/sonnet" })
  assert.equal(
    core.markLine(deepRole, "Sonnet 5.5", loop, core.esterPart(E, deepRole), E.names.name),
    `Ester · Depth · Sonnet 5.5${loop}`)
  // the classifier part's name (it signs nothing; its glance line uses it)
  assert.equal(core.esterPart(E, "attention"), "Attention")
})

test("synthetic follow-on on the leftover Response model: no orchestrator mark line in its request", async () => {
  const gate = await setup()
  try {
    const event = await gate.send("human", "что такое mutex?")
    assert.equal(event.metadata.gate.route, "direct")
    // the admission mark was already right — the bug is downstream of it
    assert.equal(event.metadata.gate.mark, "Ester · Response · Muse Ember 1.1 Free")
    await gate.emit("session.execution.succeeded", "human") // quick-answer turn ends; session model stays on Muse
    await sleep(30)
    const messages = [
      { role: "user", content: [{ type: "text", text: "старая задача" }], metadata: { gate: { route: "deep", mark: "Ester · Depth · Sonnet 5.5" } } },
      { role: "assistant", content: [{ type: "text", text: "готово\n\nEster · Depth · Sonnet 5.5" }] },
      { role: "user", content: [{ type: "text", text: "что такое mutex?" }], metadata: { gate: { route: "direct", mark: "Ester · Response · Muse Ember 1.1 Free" } } },
      { role: "assistant", content: [{ type: "text", text: "замок\n\nEster · Response · Muse Ember 1.1 Free" }] },
      { role: "user", content: [{ type: "text", text: "<background-result kind=\"subagent\">report</background-result>" }], metadata: { source: "synthetic" } },
    ]
    const seen = await gate.context("human", "auto", { model: MUSE, messages, system: [{ type: "text", text: "HOME AGENT PROMPT" }] })
    const system = seen.system.map(part => part.text).join("\n")
    assert.match(system, /End your reply with this exact line[^\n]*Ester · Response · Muse Ember 1\.1 Free/)
    assert.doesNotMatch(system, /Depth · Muse Ember/)
    assert.doesNotMatch(system, /Rule 5, your line/)
    // no `[mark: … Depth …]` orchestrator tails ride in a Response model's request
    assert.doesNotMatch(texts(seen.messages), /\[mark: [^\]]*Depth/)
    // the exact line rides at the end of the last user message (the `[mark:]` road that
    // reaches every provider) — without the quick-answer tail's tool claims: this is not
    // a weak turn, only the answering model is the Response one
    const lastUser = [...seen.messages].reverse().find(message => message.role === "user")
    assert.match(texts([lastUser]), /\[mark: the last line of your finished reply, exactly: `Ester · Response · Muse Ember 1\.1 Free`\]/)
    assert.doesNotMatch(texts([lastUser]), /quick-answer turn/)
  } finally { gate.stop() }
})

test("strong turn on the Depth model unchanged: `Ester · Depth · …` system line and `[mark:]` tail", async () => {
  const gate = await setup()
  try {
    const messages = [
      { role: "user", content: [{ type: "text", text: "сделай задачу" }], metadata: { gate: { route: "deep", mark: "Ester · Depth · Sonnet 5.5" } } },
    ]
    const seen = await gate.context("human", "auto", { model: SONNET, messages, system: [{ type: "text", text: "HOME AGENT PROMPT" }] })
    const system = seen.system.map(part => part.text).join("\n")
    assert.match(system, /Rule 5, your line: `Ester · Depth · Sonnet 5\.5`/)
    assert.match(texts(seen.messages), /\[mark: the last line of your finished reply, exactly: `Ester · Depth · Sonnet 5\.5`\]/)
  } finally { gate.stop() }
})

test("active quick-answer turn (regression guard): only the Response line, tail included", async () => {
  const gate = await setup()
  try {
    await gate.send("human", "что такое mutex?")
    const messages = [
      { role: "user", content: [{ type: "text", text: "что такое mutex?" }], metadata: { gate: { route: "direct", mark: "Ester · Response · Muse Ember 1.1 Free" } } },
    ]
    const seen = await gate.context("human", "auto", { model: MUSE, messages, system: [{ type: "text", text: "HOME AGENT PROMPT" }] })
    const system = seen.system.map(part => part.text).join("\n")
    assert.match(system, /Ester · Response · Muse Ember 1\.1 Free/)
    assert.doesNotMatch(system, /Depth · Muse Ember/)
    assert.match(texts(seen.messages), /quick-answer turn/)
    assert.match(texts(seen.messages), /Last line of the reply, exactly: `Ester · Response · Muse Ember 1\.1 Free`/)
  } finally { gate.stop() }
})
