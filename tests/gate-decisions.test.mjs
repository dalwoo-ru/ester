import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { rig, core, sleep } from "./gate-rig.mjs"

// The human's decisions on the stability review (scratchpad/reports/c25-stability-review.md, part 2). Decisions 1-3
// (vetoes, score, digest) are tested in gate-core.test.mjs, 5 (marker) in gate-strong.test.mjs, 10 in roles.test.mjs.
const HAIKU = { providerID: "claude-agent", id: "haiku" }

test("decision 4: a message steered into a running weak turn carries the unanswered one to the strong model (label + request line + ledger row); a queued one carries nothing", async () => {
  const gate = await rig({})
  const first = "что такое mutex и зачем он нужен?"
  await gate.send("human", first)
  await gate.emit("session.execution.started", "human")
  assert.equal(globalThis.__gateRole("human"), "weak")
  const second = await gate.send("human", "сколько будет 17+25?", { delivery: "steer" })
  const [one, two] = gate.decisions()
  assert.deepEqual([one.route, two.route, two.source], [core.RESPONSE, core.HARNESS, "rule:busy"])
  assert.equal(second.metadata.gate.carry, first)
  assert.deepEqual(gate.ledger().filter(row => row.at === "carry").map(row => [row.id, row.from, row.chars]), [[two.id, one.id, first.length]])
  assert.equal(second.prompt.text, "сколько будет 17+25?") // the stored message is the human's own text
  // every strong request shows the earlier message as a tail line of the overtaking one; same bytes each time
  const history = () => [{ role: "user", content: [{ type: "text", text: first }], metadata: { gate: { route: core.RESPONSE } } }, { role: "user", content: [{ type: "text", text: "сколько будет 17+25?" }], metadata: second.metadata }]
  const depth = await gate.context("human", "auto", { messages: history() })
  const shown = JSON.stringify(depth.messages.at(-1).content)
  assert.match(shown, /got no answer yet[^"]*Answer BOTH[^"]*«что такое mutex и зачем он нужен\?»/)
  assert.equal(JSON.stringify((await gate.context("human", "auto", { messages: history() })).messages), JSON.stringify(depth.messages))
  assert.doesNotMatch(JSON.stringify(depth.messages[0]), /got no answer/)
  gate.stop()
  // queued: the running turn ends first, then the queued message is taken → nothing to carry
  const queued = await rig({})
  await queued.send("human", first)
  await queued.emit("session.execution.started", "human")
  const later = await queued.send("human", "сколько будет 17+25?", { delivery: "queue" })
  assert.equal(later.metadata.gate.carry, undefined)
  assert.equal(queued.ledger().filter(row => row.at === "carry").length, 0)
  queued.stop()
  // steered into a STRONG turn: nothing to carry either
  const busy = await rig({})
  await busy.send("human", "Loop watchdog: ping")
  await busy.emit("session.execution.started", "human")
  assert.equal((await busy.send("human", "сколько будет 17+25?", { delivery: "steer" })).metadata.gate.carry, undefined)
  busy.stop()
})

test("a builder report delivered as a message of its own (`<background-result …>`) is always the orchestrator's: hard rule, no classifier call", async () => {
  const text = '<background-result kind="subagent" session="ses_1">\nSTATUS: done\nкороткий ответ: 42\n</background-result>'
  const out = core.routeText(text, core.parseVerdict("k=q d=e rw=0 c=0.99"))
  assert.deepEqual([out.route, out.source], [core.HARNESS, "rule:background-result"])
  assert.equal(core.routeText("что значит тег <background-result>?", core.parseVerdict("k=q d=e rw=0 c=0.99")).source === "rule:background-result" ? "rule" : core.RESPONSE, core.RESPONSE) // only at the start
  const gate = await rig({})
  await gate.turn("human", text)
  assert.deepEqual([gate.decisions()[0].source, gate.calls.generate.length], ["rule:background-result", 0])
  gate.stop()
})

test("decision 8: the test hooks (forced-weak marker, fake classifier file) work on a rig only (GATE_RIG=1)", async () => {
  const order = "[[w]] поправь опечатку в README.md"
  const live = await rig({ rigEnv: { GATE_RIG: "0", GATE_TEST_WEAK: "[[w]]" } }) // the variable alone, as a live server could have it
  await live.turn("human", order)
  assert.equal(live.decisions()[0].route, core.HARNESS)
  live.stop()
  const lab = await rig({ rigEnv: { GATE_TEST_WEAK: "[[w]]" } })
  await lab.turn("human", order)
  assert.deepEqual([lab.decisions()[0].route, lab.decisions()[0].source], [core.RESPONSE, "test"])
  lab.stop()
  const source = readFileSync(new URL("../plugins/gate.ts", import.meta.url), "utf8")
  for (const name of ["GATE_TEST_WEAK", "GATE_FAKE_FILE"]) assert.match(source, new RegExp(`env\\("GATE_RIG"\\) === "1" \\? env\\("${name}"\\)`), name)
})

test("decision 9: GATE_HINT, GATE_WEAK_MODELS, GATE_TIMEOUT_MS are constants now; the set of env flags is closed", () => {
  const source = readFileSync(new URL("../plugins/gate.ts", import.meta.url), "utf8")
  assert.deepEqual([...new Set(source.match(/GATE_[A-Z_]+/g))].sort(), ["GATE_ATTENTION_MODELS", "GATE_CTX_CAP", "GATE_DEFAULT_AGENT", "GATE_DIR", "GATE_FAKE_FILE", "GATE_HOME_ROW", "GATE_LOG_TEXT", "GATE_MODE", "GATE_MODELS", "GATE_RESPONSE_READ", "GATE_RESPONSE_STEPS", "GATE_RIG", "GATE_TEST_RESPONSE", "GATE_TEST_WEAK", "GATE_WEAK_READ", "GATE_WEAK_STEPS"])
  assert.deepEqual([core.DEFAULTS.timeoutMs, core.DEFAULTS.weakModels], [2000, ["claude-agent/haiku"]])
})

test("the event stream ends → the plugin subscribes again after a pause (ledger rows), and turns are seen again", async () => {
  const gate = await rig({ eventsFail: 1, roles: { explore: HAIKU } })
  await sleep(30)
  assert.deepEqual(gate.ledger().filter(row => row.at.startsWith("events.")).map(row => [row.at, row.error, row.retryMs]), [["events.end", "Error: event stream lost", core.DEFAULTS.resubscribeMs]])
  await sleep(core.DEFAULTS.resubscribeMs + 100)
  assert.deepEqual(gate.ledger().filter(row => row.at.startsWith("events.")).map(row => row.at), ["events.end", "events.resubscribe"])
  await gate.emit("session.execution.started", "human")
  await gate.send("human", "привет") // the second subscription delivers: the session is seen as busy
  assert.equal(gate.decisions()[0].source, "rule:busy")
  gate.stop()
})


test("settings file `gate.json`: read beside the plugins folder, the environment wins, test hooks never come from a file; a session on the earlier primary `orchestrator` keeps the orchestrator role", () => {
  const gate = readFileSync(new URL("../plugins/gate.ts", import.meta.url), "utf8"), roles = readFileSync(new URL("../plugins/roles.ts", import.meta.url), "utf8")
  assert.match(gate, /const FILE_SETTINGS = fileSettings\(join\(dirname\(fileURLToPath\(import\.meta\.url\)\), "\.\.", "gate\.json"\)\)/)
  assert.match(gate, /const env = \(name: string\) => \(ENV_NOW\[name\] \? process\.env\[ENV_NOW\[name\]\] \?\? FILE_SETTINGS\[ENV_NOW\[name\]\] : undefined\) \?\? process\.env\[name\] \?\? FILE_SETTINGS\[name\]/)
  assert.match(gate, /const RIG_ONLY = new Set\(\["GATE_RIG", "GATE_TEST_WEAK", "GATE_TEST_RESPONSE", "GATE_FAKE_FILE"\]\)/)
  assert.match(gate, /typeof value === "string" && !RIG_ONLY\.has\(key\)/)
  assert.match(roles, /agent === ORCHESTRATOR_AGENT \|\| agent === AUTO_AGENT \|\| agent === LEGACY_ORCHESTRATOR_AGENT/)
  assert.match(roles, /const LEGACY_ORCHESTRATOR_AGENT = "orchestrator"/)
})
