import { test } from "node:test"
import assert from "node:assert/strict"

// Loop STATUS link in the signature (human-approved simple version): ONE plain
// absolute-path line directly above the mark, only in the first strong reply
// after the loop cycle number changed vs the last shown in this dialogue.
// The gate lives only in ~/.config/opencode (no harness copy): import live core.
const core = await import(new URL("../plugins/gate-core.mjs", import.meta.url).href)

const O = "Замысел · Fable 5.2"
const STATUS = "/work/project/loop/STATUS.md"
const mark = (cycle, stage, n = 4) => `${O} · In Loop · C${cycle} · Stage ${n}: ${stage}`
const user = (text, gate) => ({ role: "user", content: [{ type: "text", text }], ...(gate ? { metadata: { gate } } : {}) })
const reply = text => ({ role: "assistant", content: [{ type: "text", text }] })
const tailOf = message => message.content.map(part => part.text).filter(text => /^\[mark: /.test(text))
const gateOf = (m, route = core.HARNESS) => ({ route, mark: m })

test("loopCycle/loopLinkLine: cycle+stage from the mark, nothing without a loop cycle", () => {
  assert.equal(typeof core.loopCycleOf, "function", "core.loopCycleOf exists")
  assert.equal(typeof core.loopLinkLine, "function", "core.loopLinkLine exists")
  assert.equal(core.loopCycleOf(mark(26, "Run")), 26)
  assert.equal(core.loopCycleOf(O), null)
  assert.equal(core.loopCycleOf(`${O} · In Loop · Paused`), null)
  assert.equal(core.loopCycleOf(`${O} · In Loop · Between cycles`), null)
  assert.equal(core.loopCycleOf(null), null)
  assert.equal(core.loopLinkLine(mark(26, "Run"), STATUS), `${STATUS} — cycle 26, stage: Run`)
  assert.equal(core.loopLinkLine(mark(0, "Goal", 1), STATUS), `${STATUS} — cycle 0, stage: Goal`)
  assert.equal(core.loopLinkLine(O, STATUS), null) // no loop -> nothing
  assert.equal(core.loopLinkLine(`${O} · In Loop · Paused`, STATUS), null)
  assert.equal(core.loopLinkLine(mark(26, "Run"), "loop/STATUS.md"), null) // not absolute -> nothing
  assert.equal(core.loopLinkLine(mark(26, "Run"), null), null)
  assert.equal(core.loopLinkLine(mark(26, "Run"), 42), null)
  assert.equal(core.loopLinkLine(`${O} · In Loop · C26 · Stage 4: `, STATUS), null) // no stage name -> nothing
})

test("cycle change: link instruction only on the current reply, mark stays the exact last line", () => {
  const old = mark(25, "Run"), live = mark(26, "Problem", 1)
  const messages = [user("a", gateOf(old)), reply(`готово\n\n${old}`), user("b", gateOf(old))]
  assert.equal(core.markTailMessages(messages, live, "Замысел", STATUS), 2)
  const link = `${STATUS} — cycle 26, stage: Problem`
  assert.equal(core.markTail(live, link), `[mark: the last line of your finished reply, exactly: \`${live}\`. Directly above it, as the line right before it, put exactly this line once, and nothing after the mark: \`${link}\`]`)
  assert.deepEqual(tailOf(messages[0]), [core.markTail(old)]) // answered: same bytes as before, no retroactive link
  assert.deepEqual(tailOf(messages[2]), [core.markTail(live, link)])
  assert.equal(tailOf(messages[2])[0].includes(STATUS), true)
  // without a status path the old behaviour is byte-identical (variant tests rely on it)
  const plain = [user("a", gateOf(old)), reply(`готово\n\n${old}`), user("b", gateOf(old))]
  core.markTailMessages(plain, live, "Замысел")
  assert.deepEqual(tailOf(plain[2]), [core.markTail(live)])
})

test("stage change only (same cycle): no link; first reply of a dialogue: link once, then shown", () => {
  const same = [user("a", gateOf(mark(26, "Run"))), reply(`ок\n\n${mark(26, "Run")}`), user("b", gateOf(mark(26, "Run")))]
  core.markTailMessages(same, mark(26, "Select", 5), "Замысел", STATUS)
  assert.deepEqual(tailOf(same[2]), [core.markTail(mark(26, "Select", 5))])
  assert.doesNotMatch(tailOf(same[2])[0], /STATUS\.md/)
  // nothing shown yet in this dialogue -> cycle appearing counts as the change
  const first = [user("a", gateOf(mark(26, "Run")))]
  core.markTailMessages(first, mark(26, "Run"), "Замысел", STATUS)
  assert.match(tailOf(first[0])[0], /cycle 26, stage: Run/)
  // ... and after that reply is in history, the next same-cycle reply gets no link
  const link = `${STATUS} — cycle 26, stage: Run`
  const second = [user("a", gateOf(mark(26, "Run"))), reply(`ок\n${link}\n${mark(26, "Run")}`), user("b", gateOf(mark(26, "Run")))]
  core.markTailMessages(second, mark(26, "Select", 5), "Замысел", STATUS)
  assert.deepEqual(tailOf(second[2]), [core.markTail(mark(26, "Select", 5))])
})

test("no loop at all: no tail link, plain dialogue untouched", () => {
  const messages = [user("a", gateOf(O)), reply(`привет\n\n${O}`), user("b", gateOf(O))]
  assert.equal(core.markTailMessages(messages, O, "Замысел", STATUS), 2) // plain handed over (named part), as before
  for (const m of messages.filter(m => m.role === "user")) assert.doesNotMatch(tailOf(m)[0], /STATUS\.md/)
  const cold = [user("a", gateOf("Fable 5.2"))]
  assert.equal(core.markTailMessages(cold, "Fable 5.2", null, STATUS), 0)
  assert.equal(cold[0].content.length, 1)
})

test("a weak (response) reply does not consume the cycle-change link", () => {
  const weakMark = `Отклик · Haiku 4.5 · In Loop · C25 · Stage 4: Run`
  const messages = [user("q", gateOf(weakMark, core.RESPONSE)), reply(`замок\n\n${weakMark}`), user("b", gateOf(mark(25, "Run")))]
  core.markTailMessages(messages, mark(26, "Run"), "Замысел", STATUS)
  assert.match(tailOf(messages[2])[0], /STATUS\.md — cycle 26, stage: Run/)
  assert.ok(tailOf(messages[2])[0].includes(STATUS))
})

test("fail-safe: garbage inputs -> no link, no throw, mark tail intact", () => {
  assert.equal(typeof core.loopLinkForReply, "function", "core.loopLinkForReply exists")
  assert.equal(core.loopLinkForReply(null, mark(26, "Run"), STATUS), `${STATUS} — cycle 26, stage: Run`)
  assert.equal(core.loopLinkForReply([null, {}, { role: "user", content: "x" }], mark(26, "Run"), STATUS), `${STATUS} — cycle 26, stage: Run`)
  assert.equal(core.loopLinkForReply([], null, STATUS), null)
  assert.equal(core.loopLinkForReply([], mark(26, "Run"), undefined), null)
  assert.equal(core.loopLinkForReply([], mark(26, "Run"), { toString() { throw new Error("boom") } }), null)
  const messages = [user("a", gateOf(mark(26, "Run")))]
  assert.doesNotThrow(() => core.markTailMessages(messages, mark(26, "Run"), "Замысел", { plain: "object" }))
  assert.deepEqual(tailOf(messages[0]), [core.markTail(mark(26, "Run"))])
})

test("normalisation keeps the link directly above the mark, mark last, exactly one link line", () => {
  const m = mark(26, "Run"), link = `${STATUS} — cycle 26, stage: Run`
  assert.equal(core.withMark(`текст\n${link}\n${m}`, m), `текст\n${link}\n${m}`)
  assert.equal(core.withMark("текст", m), `текст\n\n${m}`) // no link: unchanged joining
  const other = `${STATUS} — cycle 25, stage: Run`
  assert.equal(core.withMark(`текст\n${other}`, m), `текст\n${other}\n\n${m}`) // stale-cycle link is plain body
  const messages = [user("a", gateOf(m)), reply(`готово\n${link}\n${m}`), user("b", gateOf(m))]
  core.markMessages(messages)
  const normalized = messages[1].content[0].text
  assert.equal(normalized, `готово\n${link}\n${m}`)
  assert.equal(normalized.split("\n").at(-1), m)
  assert.equal(normalized.split("\n").filter(line => line.includes("STATUS.md")).length, 1)
})
