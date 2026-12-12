import assert from "node:assert/strict"
import { statSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { rig, sleep, STRONG } from "./gate-rig.mjs"

test("shadow: hook returns before the classifier resolves, event untouched, a ledger row is appended afterwards", async () => {
  let release
  const gate = await rig({ mode: "shadow", classifier: () => new Promise(resolve => { release = () => resolve("d=l rw=0 c=0.95") }) })
  const started = Date.now()
  const event = await gate.send("human", "что такое mutex?")
  // the classifier is still unresolved here, so returning at all proves "no wait"; the bound only has to stay far
  // below the 2 s budget (50 ms flaked once when the whole suite ran in parallel)
  assert.ok(Date.now() - started < 1000, "hook must not wait for the classifier")
  assert.equal(event.prompt.text, "что такое mutex?")
  assert.equal(event.metadata, undefined)
  assert.equal(gate.decisions().length, 0)
  await sleep(20); release(); await sleep(30)
  const [row] = gate.decisions()
  assert.equal(row.mode, "shadow")
  assert.equal(row.route, "direct")
  assert.equal(row.applied, false)
  assert.equal(row.text, "что такое mutex?")
  assert.deepEqual(row.verdict, { d: "e", rw: 0, c: 0.95 })
  assert.deepEqual(gate.calls.switchAgent, [])
  assert.deepEqual(gate.calls.switchModel, [])
  assert.equal(gate.session("human").agent, "auto")
  assert.equal(statSync(join(gate.dir, "decisions.jsonl")).mode & 0o777, 0o600)
  gate.stop()
})

test("shadow: a throwing classifier changes nothing and is logged as harness fallback", async () => {
  const gate = await rig({ mode: "shadow", classifier: () => { throw new Error("provider down") } })
  const event = await gate.send("human", "что такое mutex?")
  await sleep(30)
  assert.equal(event.prompt.text, "что такое mutex?")
  const [row] = gate.decisions()
  assert.equal(row.route, "deep")
  assert.equal(row.source, "fallback:error")
  assert.deepEqual(gate.calls.switchAgent, [])
  gate.stop()
})

test("shadow: a hard question is logged as harness, text untouched", async () => {
  const gate = await rig({ mode: "shadow", classifier: () => "d=h rw=0 c=0.9" })
  const event = await gate.send("human", "спроектируй схему шардирования для таблицы заказов")
  await sleep(30)
  assert.equal(event.prompt.text, "спроектируй схему шардирования для таблицы заказов")
  assert.deepEqual([gate.decisions()[0].route, gate.decisions()[0].reasons], ["deep", ["model-d=h"]])
  gate.stop()
})

test("off: plugin registers nothing", async () => {
  const gate = await rig({ mode: "off" })
  assert.equal(gate.hooks.size, 0)
  assert.equal(gate.commands.size, 0)
  const event = await gate.send("human", "что такое mutex?")
  assert.equal(event.prompt.text, "что такое mutex?")
  assert.equal(gate.ledger().length, 0)
})

test("enforce: classifier slower than the cap → harness after the cap, no switch; repeat of the same message → 0 classifier calls", async () => {
  const gate = await rig({ classifier: (_, signal) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve("d=l rw=0 c=0.95"), 3000)
    signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")) })
  }) })
  const started = Date.now()
  await gate.send("human", "объясни подробно, что такое mutex? и чем он отличается от семафора?") // two questions: no quick route on a timeout
  const ms = Date.now() - started
  assert.ok(ms >= 1950 && ms < 2300, `hook took ${ms} ms`) // the cap is a constant (2 s), no env flag
  const [row] = gate.decisions()
  assert.equal(row.route, "deep")
  assert.equal(row.source, "fallback:timeout")
  assert.deepEqual(gate.calls.switchAgent, [])
  gate.stop()

  const fast = await rig({ classifier: () => "d=m rw=0 c=0.9" })
  await fast.send("human", "объясни CAP-теорему") // context line: prev_route=none
  await fast.send("human", "объясни CAP-теорему") // prev_route=strong-self → another digest
  await fast.send("human", "объясни CAP-теорему") // same digest as the second → LRU
  assert.equal(fast.calls.generate.length, 2)
  assert.equal(fast.decisions()[2].classifier.cached, true)
  assert.equal(fast.decisions()[2].classifier.ms, 0)
  // the hook is not exactly-once: a second run for the same message id decides nothing new
  const again = await fast.send("human", "объясни CAP-теорему", { messageID: "msg_same" })
  await fast.hooks.get("prompt")(again)
  assert.equal(again.prompt.text, "объясни CAP-теорему") // the message text is never changed
  assert.equal(fast.calls.generate.length, 2)
  fast.stop()
})

test("enforce: default classifier = DeepSeek flash-fast#off, fallback iceman only on error / pause, then harness; digest only", async () => {
  const primary = { providerID: "commandcode", id: "deepseek/deepseek-v4.1-flash-fast", variant: "off" }
  const fallback = { providerID: "opencode-go", id: "iceman-contributor-free" }
  const gate = await rig({})
  await gate.send("human", "что такое mutex?")
  assert.deepEqual(gate.calls.generate.map(call => call.model), [primary]) // healthy primary: one call
  assert.match(gate.calls.generate[0].prompt, /Message:\nчто такое mutex\?$/)
  gate.stop()
  // primary errors → fallback answers in the same hook call
  let n = 0
  const flaky = await rig({ classifier: () => { if (n++ === 0) throw new Error("usage limit reached"); return "d=l rw=0 c=0.95" } })
  assert.equal((await flaky.send("human", "что такое mutex?")).metadata.gate.route, "direct")
  assert.deepEqual(flaky.calls.generate.map(call => call.model), [primary, fallback])
  assert.equal(flaky.decisions()[0].classifier.model, "opencode-go/iceman-contributor-free")
  flaky.stop()
  // primary's quota on pause → straight to the fallback
  const paused = await rig({ pausedRoutes: ["quota:commandcode"] })
  assert.equal((await paused.send("human", "что такое mutex?")).metadata.gate.route, "direct")
  assert.deepEqual(paused.calls.generate.map(call => call.model), [fallback])
  paused.stop()
  // unparseable primary answer → harness, fallback not asked
  const garbage = await rig({ classifier: () => "it is light" })
  assert.equal((await garbage.send("human", "что такое mutex?")).metadata.gate.route, "deep")
  assert.equal(garbage.decisions()[0].source, "fallback:parse")
  assert.equal(garbage.calls.generate.length, 1)
  garbage.stop()
  // both error → harness; both cool down, the next message goes to harness without a call
  const down = await rig({ classifier: () => { throw new Error("down") } })
  const dead = await down.send("human", "что такое mutex?")
  assert.equal(dead.metadata.gate.route, "deep")
  assert.equal(down.decisions()[0].source, "fallback:error")
  assert.equal(down.calls.generate.length, 2)
  const next = await down.send("human", "сколько будет 2+2?")
  assert.equal(next.metadata.gate.route, "deep")
  assert.equal(down.decisions()[1].source, "fallback:paused")
  assert.equal(down.calls.generate.length, 2)
  down.stop()
})

test("enforce: GATE_MODELS overrides the chain: quota:chatgpt on pause → straight to the next model; primary error → next model in the same hook call", async () => {
  const models = ["openai/gpt-6-luna#none", "commandcode/gpt-6-luna#low"]
  const paused = await rig({ models, pausedRoutes: ["quota:chatgpt"] })
  const event = await paused.send("human", "что такое mutex?")
  assert.deepEqual(paused.calls.generate.map(call => call.model), [{ providerID: "commandcode", id: "gpt-6-luna", variant: "low" }])
  assert.equal(event.metadata.gate.route, "direct")
  assert.deepEqual(paused.decisions()[0].classifier.skipped, ["openai/gpt-6-luna#none"])
  paused.stop()
  let n = 0
  const flaky = await rig({ models, classifier: () => { if (n++ === 0) throw new Error("usage limit reached"); return "d=l rw=0 c=0.95" } })
  assert.equal((await flaky.send("human", "что такое mutex?")).metadata.gate.route, "direct")
  assert.deepEqual(flaky.calls.generate.map(call => call.model.providerID), ["openai", "commandcode"])
  assert.equal(flaky.decisions()[0].classifier.model, "commandcode/gpt-6-luna#low")
  flaky.stop()
})

test("enforce: gate error never blocks admission (hook swallows everything)", async () => {
  const gate = await rig({})
  gate.state.delete("human") // session.get throws
  const event = await gate.send("human", "что такое mutex?")
  assert.equal(event.prompt.text, "что такое mutex?")
  assert.equal(gate.ledger().at(-1).at, "hook.error")
  gate.stop()
})

test("enforce: child sessions and hand-picked agents pass through untouched", async () => {
  const gate = await rig({ sessions: { child: { agent: "builder-beta", model: STRONG, parentID: "human" }, talk: { agent: "chat", model: STRONG } } })
  for (const id of ["child", "talk"]) {
    const event = await gate.send(id, "что такое mutex?")
    assert.equal(event.metadata, undefined)
    assert.equal(event.prompt.text, "что такое mutex?")
  }
  assert.deepEqual(gate.ledger(), []) // gate fully off there: no ledger row
  assert.equal(gate.calls.generate.length, 0)
  assert.deepEqual(gate.calls.switchAgent, [])
  gate.stop()
})
