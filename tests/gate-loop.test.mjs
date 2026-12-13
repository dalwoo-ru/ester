import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { rig, core, sleep } from "./gate-rig.mjs"

// Loop ↔ gate (report c25-stability-review.md, part 3): loop control is the classifier's label, the rules keep the
// watchdog prefix only; a weak turn never reads loop/**.
const project = (kind) => {
  const dir = mkdtempSync(join(tmpdir(), "gate-loop-"))
  if (kind !== "none") mkdirSync(join(dir, "loop"))
  if (kind === "stopped") writeFileSync(join(dir, "loop", "STOP"), "")
  return dir
}

test("the classifier gets one bit: loop=1 when the session's project has loop/ and no loop/STOP; `control` → strong with the hint `gate: control`", async () => {
  for (const [kind, bit] of [["active", 1], ["stopped", 0], ["none", 0]]) {
    const prompts = []
    const gate = await rig({ sessions: { human: { agent: "auto", location: { directory: project(kind) } } }, classifier: prompt => { prompts.push(prompt); return "k=c d=e rw=0 c=0.95" } })
    const { event } = await gate.turn("human", kind === "none" ? "запусти луп" : "go")
    assert.match(prompts[0], new RegExp(` loop=${bit}\\nMessage:`), kind)
    // also with no loop/ folder at all: nothing in the project gates the loop
    assert.deepEqual([event.metadata.gate.route, event.metadata.gate.cat, gate.decisions()[0].reasons.includes("category:control")], [core.HARNESS, "control", true], kind)
    const depth = await gate.context("human", "auto", { messages: [{ role: "user", content: [{ type: "text", text: "go" }], metadata: event.metadata }] })
    assert.match(JSON.stringify(depth.messages), /\[gate: control conf=hi\]/)
    gate.stop()
  }
})

test("a light question while a loop is active is still answered by the weak model; with the classifier silent it goes strong", async () => {
  const sessions = () => ({ human: { agent: "auto", location: { directory: project("active") } } })
  const gate = await rig({ sessions: sessions(), classifier: () => "k=q d=e rw=0 c=0.95" })
  await gate.turn("human", "что такое mutex?")
  assert.equal(gate.decisions()[0].route, core.RESPONSE)
  gate.stop()
  const silent = await rig({ sessions: sessions(), classifier: () => new Promise(() => {}) })
  await silent.turn("human", "status")
  assert.deepEqual([silent.decisions()[0].route, silent.decisions()[0].source], [core.HARNESS, "fallback:timeout"])
  silent.stop()
})

test("a weak turn refused a look into loop/** is handed to the orchestrator when it ends, whatever it wrote: ledger `weak-loop`, one hop", async () => {
  const gate = await rig({ history: [{ type: "assistant", content: [{ type: "text", text: "Не могу открыть эту папку.\n\nОтклик · haiku" }] }] }) // no marker in the reply
  await gate.send("human", "что такое mutex?")
  await gate.emit("session.execution.started", "human")
  globalThis.__gateWeakLoopDenied("human", "read") // what roles.ts calls on the refusal
  globalThis.__gateWeakLoopDenied("human", "grep") // a second refusal in the same turn: one row
  globalThis.__gateWeakLoopDenied("other", "read") // not a weak turn of this copy: nothing
  await gate.emit("session.execution.succeeded", "human"); await sleep(30)
  const [first] = gate.decisions()
  assert.deepEqual(gate.ledger().filter(row => row.at === "weak-loop").map(row => [row.id, row.sessionID, row.action]), [[first.id, "human", "read"]])
  assert.deepEqual(gate.ledger().filter(row => row.at === "escalate").map(row => [row.id, row.cause]), [[first.id, "weak-loop"]])
  assert.deepEqual(gate.calls.prompts.map(call => [call.text, call.metadata.gateOverride]), [["что такое mutex?", "strong"]])
  assert.equal(gate.misroutes().at(-1).signal, "weak-loop")
  gate.stop()
  // a strong turn: the global is no weak turn's business
  const depth = await rig({})
  await depth.send("human", "Loop watchdog: ping")
  globalThis.__gateWeakLoopDenied("human", "read")
  assert.equal(depth.ledger().filter(row => row.at === "weak-loop").length, 0)
  depth.stop()
})

// ---------- loop state in the mark line; /loop commands ----------
const CYCLE = (open) => ["# Cycle 3", "", "## 0 HYGIENE", "- [x] a", "## 1 PROBLEM", "- [-] b", "## 4 RUN", `- [${open}] baseline measured`, "- [ ] every variant", "## 7 RETRO", "RESULT: <…>", "- [ ] c"].join("\n")
const loopProject = (kind) => {
  const dir = mkdtempSync(join(tmpdir(), "gate-mark-"))
  if (kind === "none") return dir
  mkdirSync(join(dir, "loop", "cycles"), { recursive: true })
  writeFileSync(join(dir, "loop", "cycles", "00.md"), "# Setup\n\n## 1 GOAL\n- [x] goal\n")
  writeFileSync(join(dir, "loop", "cycles", "03.md"), CYCLE(kind === "closed" ? "x" : " ").replace(/- \[ \] (every variant|c)/g, kind === "closed" ? "- [x] $1" : "- [ ] $1"))
  if (kind === "paused") writeFileSync(join(dir, "loop", "STOP"), "human\n")
  return dir
}
const O = "Эстер · Замысел · Fable 5.2", E = "Эстер · Отклик · Haiku 4.5"
const user = (text, gate) => ({ role: "user", content: [{ type: "text", text }], ...(gate ? { metadata: { gate } } : {}) })
const reply = text => ({ role: "assistant", content: [{ type: "text", text }] })
const tailOf = message => message.content.map(part => part.text).filter(text => /^\[mark: /.test(text))

test("mark line, pure part: stage = first open line of the earliest unfinished cycle (as loop.py); three forms + between cycles; the loop part a model copied survives", () => {
  assert.deepEqual(core.loopStage([{ n: 0, text: "## 1 GOAL\n- [x] a" }, { n: 3, text: CYCLE(" ") }]), { cycle: 3, n: 4, name: "Run" })
  assert.deepEqual(core.loopStage([{ n: 0, text: "## 2 METRICS\n- [?] which one" }, { n: 3, text: CYCLE(" ") }]), { cycle: 0, n: 2, name: "Metrics" }) // a re-opened setup goes first
  assert.equal(core.loopStage([{ n: 3, text: "## 7 RETRO\n- [x] a\n- [-] b" }]), null)
  assert.equal(core.markLine("deep", "Fable 5.2", core.loopSuffix(null), "Замысел", "Эстер"), O)
  assert.equal(core.markLine("deep", "Fable 5.2", core.loopSuffix({ stage: { cycle: 25, n: 4, name: "Run" } }), "Замысел", "Эстер"), `${O} · In Loop · C25 · Stage 4: Run`)
  assert.equal(core.loopSuffix({ stage: { cycle: 0, n: 1, name: "Goal" } }), " · In Loop · C0 · Stage 1: Goal") // the setup cycle
  assert.equal(core.markLine("response", "Haiku 4.5", core.loopSuffix({ paused: true }), "Отклик", "Эстер"), `${E} · In Loop · Paused`)
  assert.equal(core.loopSuffix({}), " · In Loop · Between cycles")
  for (const line of [`${O} · In Loop · Stage 4: Run`, `${O} · In Loop · C25 · Stage 4: Run`, `${E} · In Loop · Paused`, `${O} · In Loop · Between cycles`]) { assert.ok(core.MARK.test(line), line); assert.equal(core.markBase(line), line.split(" · In Loop")[0]) }
  // what models see: the stored label is from admission (stage 4); a reply whose copied line says "Paused" keeps it,
  // an invented loop part or a wrong name is replaced by the stored line, a plain line stays plain
  const stored = `${O} · In Loop · C3 · Stage 4: Run`
  const messages = [user("a", { route: core.HARNESS, mark: stored }), reply(`поставил на паузу\n\n${O} · In Loop · Paused`), user("b", { route: core.HARNESS, mark: stored }), reply(`ок\n\n${O} · In Loop · как-то так`),
    user("c", { route: core.HARNESS, mark: stored }), reply(`ок\n\nЗамысел · GPT · In Loop · Paused`), user("d", { route: core.HARNESS, mark: stored }), reply("без метки"), user("e", { route: core.HARNESS, mark: O }), reply(`вне лупа\n\n${O}`), user("f", { route: core.HARNESS, mark: stored })]
  core.markMessages(messages)
  assert.deepEqual(messages.filter(m => m.role === "assistant").map(m => m.content[0].text.split("\n").at(-1)), [`${O} · In Loop · Paused`, stored, stored, stored, O, ])
  // the exact line for the orchestrator: an answered message carries the line of its reply (same bytes in every later
  // request), the one being answered the live line; a dialogue that never had a loop part has no tail at all
  assert.equal(core.markTailMessages(messages, `${O} · In Loop · C3 · Stage 5: Select`), 6)
  assert.deepEqual(messages.filter(m => m.role === "user").map(m => tailOf(m)[0] ?? null), [core.markTail(`${O} · In Loop · Paused`), core.markTail(stored), core.markTail(stored), core.markTail(stored), core.markTail(O), core.markTail(`${O} · In Loop · C3 · Stage 5: Select`)]) // the plain one too: replies before it carried a loop part
  const cold = [user("a", { route: core.HARNESS, mark: "Замысел · fable · In Loop · C1 · Stage 4: Run" })] // label made before the catalog had the display name
  core.markTailMessages(cold, `${O} · In Loop · Paused`)
  assert.deepEqual(tailOf(cold[0]), [core.markTail(`${O} · In Loop · Paused`)])
  const plain = [user("a", { route: core.HARNESS, mark: O })]
  assert.equal(core.markTailMessages(plain, O), 0)
  assert.equal(plain[0].content.length, 1)
  // with the name of the work from the charter the plain line is handed over as well (the only road on `claude-agent`)
  const named = [user("a", { route: core.HARNESS, mark: O }), reply(`готово\n\n${O}`), user("b", { route: core.HARNESS, mark: O })]
  assert.equal(core.markTailMessages(named, O, "Замысел"), 2)
  assert.deepEqual(tailOf(named[2]), [core.markTail(O)])
  assert.equal(core.markTailMessages([user("a", { route: core.HARNESS, mark: "Fable 5.2" })], "Fable 5.2", "Замысел"), 0)
  for (const rule of [core.AUTO_AGENT_RULE, core.AUTO_AGENT_RULE_READ, core.DEPTH_MARK_RULE(O), core.RESPONSE_TAIL(E), core.RESPONSE_TAIL(E, { read: true }), core.RESPONSE_PROMPT, core.RESPONSE_PROMPT_READ]) assert.doesNotMatch(rule, /STATUS:/) // the status line is gone: the mark is the only fixed last line
  assert.match(core.AUTO_AGENT_RULE, /as the very last line, nothing after it;[^\n]*`… · In Loop · C<cycle> · Stage <n>: <name>` or `… · In Loop · Paused`[^\n]*copy it/)
})

test("mark line, plugin: plain / In Loop · C<cycle> · Stage / In Loop · Paused on both routes, read from the loop files of the session's project", async () => {
  const catalog = [{ providerID: "claude-agent", id: "haiku", name: "Haiku 4.5", limit: { context: 150000 } }, { providerID: "claude-agent", id: "claude-fable-5-2[1m]", name: "Fable 5.2", limit: { context: 300000 } }]
  const depthModel = { providerID: "claude-agent", id: "claude-fable-5-2[1m]" }
  for (const [kind, suffix] of [["none", ""], ["stage", " · In Loop · C3 · Stage 4: Run"], ["paused", " · In Loop · Paused"], ["closed", " · In Loop · Between cycles"]]) {
    const directory = loopProject(kind)
    const gate = await rig({ catalog, sessions: { human: { agent: "auto", location: { directory } } }, classifier: prompt => /mutex/.test(prompt) ? "k=q d=e rw=0 c=0.95" : "k=t d=h rw=1 c=0.95" })
    globalThis.__gateLoopDirected("human", "go", directory) // this session directs the loop (what roles.ts reports after `loop go`)
    // weak route: the label and the exact line in the tail of the request
    const light = await gate.send("human", "что такое mutex?")
    assert.equal(light.metadata.gate.mark, E + suffix, kind)
    await gate.emit("session.execution.started", "human"); await gate.resolve("human", "auto")
    const response = await gate.context("human", "auto", { messages: [user("что такое mutex?", light.metadata.gate)] })
    assert.ok(response.messages.at(-1).content.at(-1).text.endsWith(`Last line of the reply, exactly: \`${E + suffix}\`]`), kind)
    await gate.emit("session.execution.succeeded", "human")
    // strong route: label at admission, live line at the end of the human message (never in the system prompt)
    const hard = await gate.send("human", "почини тест")
    assert.equal(hard.metadata.gate.mark, O + suffix, kind)
    const history = () => [user("что такое mutex?", light.metadata.gate), reply(`замок\n\n${E + suffix}`), user("почини тест", hard.metadata.gate)]
    const depth = await gate.context("human", "auto", { model: depthModel, messages: history() })
    assert.deepEqual(tailOf(depth.messages[2]), [core.markTail(O + suffix)], kind) // no loop: the line with the name of the work is handed over all the same
    assert.ok(depth.system.at(-1).text.startsWith(core.DEPTH_MARK_RULE(O)), kind) // the system part stays one constant per model
    assert.deepEqual(tailOf(depth.messages[0]), [], kind)                    // a weak message gets no orchestrator line
    if (kind === "stage") { // the state changes inside the turn (the orchestrator paused the loop): the next request hands over the new line
      writeFileSync(join(directory, "loop", "STOP"), "x\n")
      const later = await gate.context("human", "auto", { model: depthModel, messages: history() })
      assert.deepEqual(tailOf(later.messages[2]), [core.markTail(`${O} · In Loop · Paused`)])
    }
    gate.stop()
  }
})

test("loop part of the mark is session-scoped: only the session that directs the loop shows it, from /loop <text> | resume | `loop` go until /loop clear; the binding survives a restart", async () => {
  const catalog = [{ providerID: "claude-agent", id: "haiku", name: "Haiku 4.5", limit: { context: 150000 } }, { providerID: "claude-agent", id: "claude-fable-5-2[1m]", name: "Fable 5.2", limit: { context: 300000 } }]
  const depthModel = { providerID: "claude-agent", id: "claude-fable-5-2[1m]" }
  const directory = loopProject("paused") // a loop with an old loop/STOP, started in no session the gate knows
  const sessions = () => ({ human: { agent: "auto", location: { directory } }, other: { agent: "auto", title: "Chat [B]", location: { directory } } })
  const attention = prompt => /Message:\nчто с лупом/.test(prompt) ? "k=c d=h rw=0 c=0.95" : /Message:\nпривет/.test(prompt) ? "k=q d=e rw=0 c=0.95" : "k=t d=h rw=1 c=0.95"
  let gate = await rig({ catalog, sessions: sessions(), classifier: attention })
  const markOf = async (session, text) => (await gate.send(session, text)).metadata.gate.mark
  const liveTail = async (session, sent) => tailOf((await gate.context(session, "auto", { model: depthModel, messages: [user("x", sent.metadata.gate)] })).messages[0])
  // 1. fresh session, old STOP: plain on both routes; looking at the loop binds nothing
  assert.equal(await markOf("human", "привет"), E)
  assert.equal(await markOf("human", "почини тест"), O)
  for (const cmd of ["status", "brief", "rules", "note", "stop", "health", "lock"]) globalThis.__gateLoopDirected("human", cmd, directory)
  assert.equal(await markOf("human", "/loop"), O)
  assert.equal(await markOf("human", "/loop pause"), O)
  // 2. start: /loop resume makes this session the director; the state is read from the files
  const resumed = await gate.send("human", "/loop resume")
  assert.equal(resumed.metadata.gate.mark, `${O} · In Loop · Paused`) // admitted while STOP is still there
  unlinkSync(join(directory, "loop", "STOP"))                          // the orchestrator ran `loop go`
  assert.deepEqual(await liveTail("human", resumed), [core.markTail(`${O} · In Loop · C3 · Stage 4: Run`)])
  assert.equal(await markOf("human", "привет"), `${E} · In Loop · C3 · Stage 4: Run`)
  // the other session of the same project: plain, and a message about the loop tells the orchestrator who directs
  assert.equal(await markOf("other", "привет"), E)
  const asked = await gate.send("other", "что с лупом?")
  assert.equal(asked.metadata.gate.mark, O)
  assert.deepEqual(asked.metadata.gate.director, { id: "human" })
  assert.deepEqual(await liveTail("other", asked), [core.markTail(O)]) // no loop part; the name of the work rides here
  const told = await gate.context("other", "auto", { model: depthModel, messages: [user("что с лупом?", asked.metadata.gate)] })
  assert.match(told.messages[0].content.find(part => /^\[loop: /.test(part.text ?? ""))?.text ?? "", /^\[loop: [^\n]*directed from another session \(human\), not from this one[^\n]*say which session directs/)
  assert.equal((await gate.send("other", "почини тест")).metadata.gate.director, undefined) // not about the loop: no line
  assert.equal((await gate.send("human", "что с лупом?")).metadata.gate.director, undefined) // the director itself: no line
  // 3. pause
  writeFileSync(join(directory, "loop", "STOP"), "human\n")
  assert.equal(await markOf("human", "почини тест"), `${O} · In Loop · Paused`)
  assert.equal(await markOf("other", "почини тест"), O)
  // restart: the binding is on disk
  gate.stop()
  gate = await rig({ catalog, sessions: sessions(), classifier: attention, dir: gate.dir })
  assert.equal(await markOf("human", "привет"), `${E} · In Loop · Paused`)
  assert.equal(await markOf("other", "привет"), E)
  // /loop clear from a session that does not direct changes nothing; from the director → plain at once and after
  assert.equal(await markOf("other", "/loop clear"), O)
  assert.equal(await markOf("human", "привет"), `${E} · In Loop · Paused`)
  const cleared = await gate.send("human", "/loop clear")
  assert.equal(cleared.metadata.gate.mark, O)
  assert.deepEqual(await liveTail("human", cleared), [core.markTail(O)]) // the plain line, with the name of the work
  // … but with the earlier replies of the dialogue in view (they end in a loop part) the plain line is handed over, or the model copies the old ending
  const dialogue = [user("/loop pause", { route: core.HARNESS, mark: `${O} · In Loop · C3 · Stage 4: Run` }), reply(`пауза\n\n${O} · In Loop · Paused`), user("/loop clear", cleared.metadata.gate)]
  const after = await gate.context("human", "auto", { model: depthModel, messages: dialogue })
  assert.deepEqual(after.messages.map(message => message.role === "user" ? tailOf(message) : null), [[core.markTail(`${O} · In Loop · Paused`)], null, [core.markTail(O)]])
  assert.equal(await markOf("human", "привет"), E)
  // a tool call that starts or advances the loop binds (plain-language start); the last one to do so directs
  unlinkSync(join(directory, "loop", "STOP"))
  globalThis.__gateLoopDirected("other", "go", directory)
  assert.equal(await markOf("other", "привет"), `${E} · In Loop · C3 · Stage 4: Run`)
  assert.equal(await markOf("human", "привет"), E)
  const elsewhere = await gate.send("human", "/loop")
  assert.deepEqual(elsewhere.metadata.gate.director, { id: "other", title: "Chat  B" })
  assert.match(core.directorLine(elsewhere.metadata.gate.director), /another session — "Chat  B" \(other\)/)
  assert.equal(await markOf("human", "/loop новая цель"), `${O} · In Loop · C3 · Stage 4: Run`) // took the direction over
  assert.equal(await markOf("other", "привет"), E)
  assert.deepEqual(gate.ledger().filter(row => row.at === "loop-director").map(row => [row.sessionID, row.on, row.why, row.before ?? null]),
    [["human", true, "/loop resume", null], ["human", false, "/loop clear", "human"], ["other", true, "tool:go", null], ["human", true, "/loop goal", "other"]])
  assert.deepEqual(core.LOOP_DIRECTS, ["init", "setup", "new", "go"])
  gate.stop()
})

test("/loop <text> | pause | resume | clear | bare (the set of the native /goal): the command as typed is the message, strong by the hard rule with no classifier call, its meaning rides as a request-only tail", async () => {
  let asked = 0
  const gate = await rig({ classifier: () => { asked++; return "k=q d=e rw=0 c=0.99" } })
  const command = gate.commands.get("loop")
  assert.match(command.description, /\/loop <goal or direction>[^\n]*\/loop pause[^\n]*\/loop resume[^\n]*\/loop clear[^\n]*\/loop \(status\)/)
  const typed = ["снизь долю ошибок маршрута до 2%", "pause", "resume", "clear", ""]
  for (const text of typed) await command.execute({ sessionID: "human", prompt: { text }, delivery: "queue" })
  assert.deepEqual(gate.calls.prompts.map(call => call.text), ["/loop снизь долю ошибок маршрута до 2%", "/loop pause", "/loop resume", "/loop clear", "/loop"])
  for (const text of gate.calls.prompts.map(call => call.text)) {
    const { event } = await gate.turn("human", text)
    assert.deepEqual([event.metadata.gate.route, gate.decisions().at(-1).source], [core.HARNESS, "rule:mention"], text)
  }
  assert.equal(asked, 0)
  assert.deepEqual(["/loop", " /loop  ", "/loop pause", "/loop RESUME", "/loop clear", "/loop pause after this cycle", "/loop сделай X", "запусти луп", "/looping", "/goal x"].map(core.loopCommandOf),
    ["status", "status", "pause", "resume", "clear", "goal", "goal", null, null, null])
  const messages = () => [user("/loop снизь долю ошибок до 2%"), user("/loop pause"), user("/loop resume"), user("/loop clear"), user("/loop"), user("запусти луп")]
  for (const agent of ["auto", "orchestrate"]) {
    const context = await gate.context("human", agent, { messages: messages() })
    const tails = context.messages.map(message => message.content.map(part => part.text).find(text => /^\[\/loop/.test(text)) ?? null)
    assert.match(tails[0], /^\[\/loop <text>: [^\n]*No loop yet[^\n]*cmd `init`[^\n]*this text as the goal[^\n]*A loop exists → cmd `note`[^\n]*cmd `go`/, agent)
    assert.match(tails[1], /^\[\/loop pause: [^\n]*cmd `stop`[^\n]*builders already running finish the one line/, agent)
    assert.match(tails[2], /^\[\/loop resume: [^\n]*cmd `go`[^\n]*Already running → change nothing/, agent)
    assert.match(tails[3], /^\[\/loop clear: [^\n]*`\[-\]`[^\n]*"stopped early"[^\n]*cmd `stop`[^\n]*Do NOT open the next cycle[^\n]*never delete/, agent)
    assert.match(tails[4], /^\[\/loop: [^\n]*cmd `status`, in one line[^\n]*Change nothing/, agent)
    assert.equal(tails[5], null, agent)
  }
  const other = await gate.context("human", "build", { messages: messages() })
  assert.ok(other.messages.every(message => message.content.length === 1))
  gate.stop()
})
