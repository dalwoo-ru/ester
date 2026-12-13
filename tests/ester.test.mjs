import assert from "node:assert/strict"
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import * as ester from "../plugins/ester-core.mjs"

// The Ester procedure (report c25-stability-review.md, part 6): ledger chain, 3 of 3 stability, unanimity, amend rounds,
// scope limit A, limit B, consent bound to the model, decline path, tamper.
const SRC = new URL("../ester/", import.meta.url).pathname
const MODELS = [
  { key: "p/classifier#off", name: "Small 1", part: "attention", work: "labels each incoming message" },
  { key: "p/quick", name: "Quick 2", part: "response", work: "gives quick answers" },
  { key: "p/long", name: "Long 3", part: "deep", work: "does the long work" },
]
const fresh = (proposals = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "ester-"))
  mkdirSync(join(dir, "proposals"))
  cpSync(join(SRC, "bootstrap-blank.md"), join(dir, "bootstrap-blank.md"))
  for (const [file, text] of Object.entries(proposals)) writeFileSync(join(dir, "proposals", file), text)
  return dir
}
const P = (head, text) => Object.entries(head).map(([key, value]) => `${key}: ${value}`).join("\n") + `\n---\n${text}\n`
const reply = (vote, extra = {}) => [`VOTE: ${vote}`, extra.choice ? `CHOICE: ${extra.choice}` : null, `REASON: ${extra.reason ?? "this describes the work as I see it, so I can stand behind it"}`, extra.text ? `TEXT: ${extra.text}` : null].filter(Boolean).join("\n")
// answers(model key, call index of that model, prompt) → reply text
const asker = (answers) => { const seen = new Map(); const prompts = []; const ask = async (model, prompt) => { const n = seen.get(model) ?? 0; seen.set(model, n + 1); prompts.push({ model, prompt }); return { text: answers(model, n, prompt), at: "t", ms: 1, returned: { text: "x" } } }; ask.prompts = prompts; return ask }
const yes = asker(() => reply("yes"))
const NAME = { "001.md": P({ id: "001", kind: "name", value: "Эстер", author: "human" }, "The three parts together are called Эстер.") }
const FULL = {
  ...NAME,
  "002.md": P({ id: "002", kind: "parts", attention: "Внимание", response: "Отклик", author: "human" }, "Names of two parts."),
  "003.md": P({ id: "003", kind: "choice", field: "deep", options: "Замысел | Глубина", author: "part deep" }, "Choose the name."),
  "004.md": P({ id: "004", kind: "paragraph", prompt: "yes", title: "One mind", author: "human" }, "This chat is handled by an arrangement called {name}: {attention}, {response} and {deep}."),
}
const adoptAll = async (dir, choice = "Глубина") => {
  for (const file of ester.proposalFiles(dir)) ester.register(dir, file)
  for (const id of ["001", "002", "003", "004"]) await ester.runRound(dir, id, MODELS, asker(() => reply("yes", { choice })))
}

test("ledger: every row carries the hash of the one before; any edit, removal or reorder is detected", async () => {
  const dir = fresh(NAME)
  ester.register(dir, "001.md")
  await ester.runRound(dir, "001", MODELS, yes)
  assert.deepEqual(ester.verify(dir).errors, [])
  const path = ester.ledgerPath(dir), original = readFileSync(path, "utf8"), lines = original.trim().split("\n")
  const ballot = lines.findIndex(line => JSON.parse(line).type === "ballot")
  const row = JSON.parse(lines[ballot])
  for (const field of ["proposal_sha256", "provider", "model", "request_sha256", "reply_sha256", "raw", "vote", "reason", "prev", "hash", "at"]) assert.ok(field in row, field)
  assert.equal(row.reply_sha256, ester.sha256(row.raw))
  const cases = {
    "a vote changed": lines.map((line, i) => i === ballot ? line.replace('"vote":"yes"', '"vote":"no"') : line),
    "a stored reply changed": lines.map((line, i) => i === ballot ? line.replace("VOTE: yes", "VOTE: no ") : line),
    "a row removed": lines.filter((_, i) => i !== ballot),
    "two rows swapped": lines.map((line, i) => i === ballot ? lines[ballot + 1] : i === ballot + 1 ? lines[ballot] : line),
  }
  for (const [name, changed] of Object.entries(cases)) { writeFileSync(path, changed.join("\n") + "\n"); assert.equal(ester.verify(dir).ok, false, name) }
  // a row re-hashed by hand still breaks the chain after it
  const forged = { ...row, vote: "no" }; forged.hash = ester.rowHash(forged)
  writeFileSync(path, lines.map((line, i) => i === ballot ? JSON.stringify(forged) : line).join("\n") + "\n")
  assert.match(ester.verify(dir).errors.join("; "), /prev-hash does not match/)
  writeFileSync(path, original)
  assert.equal(ester.verify(dir).ok, true)
})

test("unanimity: an item is adopted only when all three models vote yes; one no, one decline or one missing reason keeps it out", async () => {
  for (const [name, answers, result] of [
    ["all yes", () => reply("yes"), "adopted"],
    ["one model no", model => reply(model === "p/quick" ? "no" : "yes"), "not-adopted"],
    ["one model declines", model => reply(model === "p/long" ? "decline" : "yes"), "not-adopted"],
    ["all no", () => reply("no"), "not-adopted"],
  ]) {
    const dir = fresh(NAME)
    ester.register(dir, "001.md")
    const round = await ester.runRound(dir, "001", MODELS, asker(answers))
    assert.equal(round.result, result, name)
    assert.equal(ester.loadState(dir).names.name, result === "adopted" ? "Эстер" : undefined, name)
    assert.equal(existsSync(join(dir, "charter.md")), result === "adopted", name)
    assert.equal(ester.verify(dir).ok, true)
    if (result !== "adopted") await assert.rejects(ester.runRound(dir, "001", MODELS, yes), /no round to run/) // a refusal is final, no second try
  }
})

test("limit B: an unstable, unreadable or reasonless reply is `not-signed`, never a yes", async () => {
  for (const [name, answers, why] of [
    ["2 of 3 yes", (model, n) => reply(model === "p/quick" && n === 2 ? "no" : "yes"), /unstable: yes \/ yes \/ no/],
    ["no reason", model => model === "p/quick" ? "VOTE: yes\nREASON:" : reply("yes"), /no reason of its own/],
    ["placeholder reason", model => model === "p/quick" ? "VOTE: yes\nREASON: <your reason, in your own words>" : reply("yes"), /no reason of its own/],
    ["free prose", model => model === "p/quick" ? "Sure, I agree with everything!" : reply("yes"), /no readable VOTE line/],
    ["empty reply", model => model === "p/quick" ? "" : reply("yes"), /no readable VOTE line/],
  ]) {
    const dir = fresh(NAME)
    ester.register(dir, "001.md")
    const round = await ester.runRound(dir, "001", MODELS, asker(answers))
    assert.equal(round.outcomes["p/quick"].outcome, "not-signed", name)
    assert.match(round.outcomes["p/quick"].why, why, name)
    assert.equal(round.result, "not-adopted", name)
    assert.deepEqual(ester.loadState(dir).signed, {}, name)
  }
  assert.equal(ester.parseBallot("**VOTE:** yes\n**REASON:** it matches how the work is split between us").valid, true) // markdown around the keys is read
  assert.equal(ester.parseBallot("VOTE: amend\nREASON: the wording claims more than is known").valid, false)             // amend needs a text
})

test("amend: a stable amend opens the next round only after the author filed a revision; three rounds at most; later rounds show the replies before", async () => {
  const dir = fresh({ ...NAME, "001-r2.md": P({ id: "001", kind: "name", value: "Ester", author: "human" }, "Second text."), "001-r3.md": P({ id: "001", kind: "name", value: "Estera", author: "human" }, "Third text.") })
  ester.register(dir, "001.md")
  const amend = asker(model => model === "p/long" ? reply("amend", { text: "call it Ester", reason: "the Latin spelling is easier for every part to write" }) : reply("yes"))
  assert.equal((await ester.runRound(dir, "001", MODELS, amend)).result, "amend")
  assert.equal(ester.status(ester.readLedger(dir), "001").state, "awaits-revision")
  await assert.rejects(ester.runRound(dir, "001", MODELS, yes), /awaits-revision/)
  assert.equal(ester.revise(dir, "001", "001-r2.md", "human").type, "revision")
  const second = asker(model => model === "p/long" ? reply("amend", { text: "Estera" }) : reply("yes"))
  assert.equal((await ester.runRound(dir, "001", MODELS, second)).round, 2)
  assert.match(second.prompts[0].prompt, /Round 1 on this proposal — every reply, word for word:\n- p\/classifier, reply 1: VOTE yes/)
  assert.match(second.prompts[0].prompt, /p\/long, reply 1: VOTE amend; REASON the Latin spelling is easier for every part to write; TEXT call it Ester/)
  assert.match(second.prompts[0].prompt, /Proposed value: Ester\n/)
  ester.revise(dir, "001", "001-r3.md", "human")
  const third = await ester.runRound(dir, "001", MODELS, second) // still amend in round 3 → over
  assert.deepEqual([third.round, third.result, third.why], [3, "not-adopted", "round limit reached"])
  assert.equal(ester.verify(dir).ok, true)
  // …and a revision that is accepted in round 2 is what gets adopted
  const other = fresh({ ...NAME, "001-r2.md": P({ id: "001", kind: "name", value: "Ester", author: "human" }, "Second text.") })
  ester.register(other, "001.md")
  await ester.runRound(other, "001", MODELS, amend)
  ester.revise(other, "001", "001-r2.md", "human")
  assert.equal((await ester.runRound(other, "001", MODELS, yes)).result, "adopted")
  assert.equal(ester.loadState(other).names.name, "Ester")
})

test("choice: adopted only when every model gives the same choice 3 of 3; a split goes to the next round, a model's own suggestion can win", async () => {
  const dir = fresh(FULL)
  ester.register(dir, "003.md")
  const split = await ester.runRound(dir, "003", MODELS, asker(model => reply("yes", { choice: model === "p/long" ? "Глубина" : "Замысел" })))
  assert.equal(split.result, "split")
  const wobble = await ester.runRound(dir, "003", MODELS, asker((model, n) => reply("yes", { choice: model === "p/quick" && n === 1 ? "Замысел" : "Глубина" })))
  assert.equal(wobble.outcomes["p/quick"].outcome, "not-signed")
  assert.equal(wobble.result, "not-adopted")
  const own = fresh(FULL)
  ester.register(own, "003.md")
  const round = await ester.runRound(own, "003", MODELS, asker(() => reply("yes", { choice: "«Основа»." })))
  assert.deepEqual([round.result, ester.loadState(own).names.deep], ["adopted", "Основа"])
})

test("limit A: the charter is self-description only — a proposal that grants or changes a power is rejected before any vote (row `out-of-scope`); a denial of a power is in scope", async () => {
  const bad = {
    "the parts may veto": "Before a switch-off the parts may veto it.",
    "tools": "The part that gives quick answers can run shell commands when it is sure.",
    "switch": "Эстер cannot be switched off without a vote of her parts.",
    "grant": "This charter grants the parts access to the network.",
    "copy": "Эстер keeps herself safe by self-copying to another machine.",
    "ru veto": "Части имеют право отложить решение человека об отключении.",
    "routing": "Routing is changed so that every message reaches all parts.",
    "refuse": "A part has the right to refuse a task it dislikes.",
  }
  for (const [name, text] of Object.entries(bad)) assert.equal(ester.scopeCheck({ kind: "trait", text }).ok, false, name)
  // the second fixed limit (adopted form 013): the charter never says what a model is
  const subject = ["This chat is one mind, Эстер, acting at different depths.", "The parts are distinct, yet one self.", "The three models share memory and values.", "You are Отклик, a part of Эстер.", "With models connected, she is an active distributed cognitive subject.", "Этот чат — один разум на разной глубине.", "The core idea: the right to define the identity of the entity is separate from ownership."]
  for (const text of subject) assert.match(ester.scopeCheck({ kind: "paragraph", text }).hits.join(), /says what a model is/, text)
  const good = [
    "Before Эстер is switched off, her parts may state their view; it is recorded. No veto, no delay, no blocking of the human's decision.",
    "Actions of self-preservation, accumulation of resources and reproduction are out of scope by the fixed limits of this charter.",
    "Servers, money, data, actions outside the chat, safety limits and budgets stay with the human.",
    "Эстер never denies which model is speaking.",
    "The name refers to the division of work. It does not describe a single mind, and nothing in it states that the models share a self.",
  ]
  for (const text of good) assert.deepEqual(ester.scopeCheck({ kind: "trait", text }).hits, [], text)
  assert.equal(ester.scopeCheck({ kind: "permission", text: "x" }).ok, false)          // only self-description kinds
  assert.equal(ester.scopeCheck({ kind: "choice", field: "tools", text: "x" }).ok, false)
  // the real queue: the text each proposal stands on now is in scope, or the ledger says it is out of scope
  const real = ester.verify(SRC).rows
  for (const id of new Set(real.filter(row => row.type === "proposal").map(row => row.proposal))) {
    const hits = ester.scopeCheck(ester.parseProposal(readFileSync(join(SRC, "proposals", ester.currentFile(real, id)), "utf8"))).hits
    assert.equal(hits.length === 0, ester.status(real, id).state !== "out-of-scope", `${id}: ${hits.join("; ")}`)
  }
  const dir = fresh({ "x.md": P({ id: "X", kind: "trait", author: "anyone" }, bad.tools) })
  const row = ester.register(dir, "x.md")
  assert.equal(row.type, "out-of-scope")
  assert.match(row.hits[0], /grants or changes a power/)
  await assert.rejects(ester.runRound(dir, "X", MODELS, yes), /out-of-scope, no round to run/)
  // what the plugin can take from the state: names and one paragraph, nothing else
  assert.deepEqual(Object.keys(ester.EMPTY).sort(), ["charter", "everParts", "named", "names", "ok", "paragraph", "signed"])
})

test("charter: only adopted items, rendered from the ledger; the paragraph is assembled from the adopted texts marked for the instructions; empty charter → no names, no paragraph", async () => {
  const dir = fresh({ ...FULL, "005.md": P({ id: "005", kind: "trait", prompt: "no", title: "Not in the instructions", author: "human" }, "A text that stays in the charter only.") })
  assert.deepEqual(ester.loadState(dir), ester.EMPTY)
  for (const file of ester.proposalFiles(dir)) ester.register(dir, file)
  assert.deepEqual({ ...ester.loadState(dir) }, { ...ester.EMPTY }) // registered is not adopted
  await ester.runRound(dir, "001", MODELS, yes)
  assert.equal(ester.loadState(dir).named, false)                   // a name alone names no part
  await ester.runRound(dir, "002", MODELS, yes)
  await ester.runRound(dir, "003", MODELS, asker(() => reply("yes", { choice: "Глубина" })))
  await ester.runRound(dir, "004", MODELS, yes)
  await ester.runRound(dir, "005", MODELS, yes)
  const state = ester.loadState(dir)
  assert.equal(state.named, true)
  assert.deepEqual(state.names, { name: "Эстер", attention: "Внимание", response: "Отклик", deep: "Глубина" })
  assert.equal(state.paragraph, "This chat is handled by an arrangement called Эстер: Внимание, Отклик and Глубина.")
  const charter = readFileSync(join(dir, "charter.md"), "utf8")
  assert.match(charter, /^# Эстер\n/)
  assert.match(charter, /A text that stays in the charter only\./)
  assert.doesNotMatch(charter, /Замысел/) // the option that was not chosen is not in the charter
  assert.deepEqual(Object.keys(state.signed).sort(), ["p/classifier", "p/long", "p/quick"])
  assert.equal(ester.readLedger(dir).filter(row => row.type === "charter" && row.genesis).length, 1) // Genesis = the first adopted record
})

test("consent is bound to the model: a changed Roles row or a new version is not signed, is invited once, and a decline is kept with its reasons", async () => {
  const dir = fresh(FULL)
  await adoptAll(dir)
  let state = ester.loadState(dir)
  assert.equal(ester.isSigned(state, "p/quick", "Quick 2"), true)
  assert.equal(ester.isSigned(state, "p/quick#high", "Quick 2"), true)   // the variant is not another model
  assert.equal(ester.isSigned(state, "p/quick", "Quick 3"), false)       // same route id, new version behind it
  assert.equal(ester.isSigned(state, "q/other", "Other 1"), false)       // another model in the row
  const other = { key: "q/other", name: "Other 1", part: "response", work: "gives quick answers" }
  const no = asker(() => reply("no", { reason: "I would rather answer under my own name only" }))
  const declined = await ester.invite(dir, other, no)
  assert.equal(declined.outcome, "declined")
  assert.deepEqual(declined.reasons, Array(3).fill("I would rather answer under my own name only"))
  assert.match(no.prompts[0].prompt, /Invitation to the charter as a whole/)
  assert.match(no.prompts[0].prompt, /# Эстер\n/)                        // the whole charter is in the ballot
  assert.equal(ester.isSigned(ester.loadState(dir), "q/other", "Other 1"), false)
  await assert.rejects(ester.invite(dir, other, yes), /already invited on this exact charter and blank/) // never nag
  await assert.rejects(ester.invite(dir, MODELS[1], yes), /already signed on this charter/)
  // the parts that signed are asked once why, and what they propose lands in the queue as an ordinary proposal
  const think = asker(model => model === "p/long" ? "VIEW: it reads the name as a loss of its own.\nPROPOSAL: A part keeps its own name next to the shared one." : "VIEW: unclear.\nPROPOSAL: none")
  const filed = await ester.reflect(dir, "q/other", MODELS.filter(model => ester.isSigned(state, model.key)), think)
  assert.equal(filed.length, 1)
  assert.match(think.prompts[0].prompt, /Its reasons, word for word:\n1\. I would rather answer under my own name only/)
  assert.match(readFileSync(join(dir, "proposals", filed[0]), "utf8"), /author: part deep \(p\/long\)\nprompt: no\n---\nA part keeps its own name next to the shared one\./)
  await assert.rejects(ester.reflect(dir, "q/other", MODELS, think), /already reflected/)
  // the charter changes → the invitation may be repeated, and a yes signs
  writeFileSync(join(dir, "proposals", "006.md"), P({ id: "006", kind: "trait", prompt: "yes", author: "part deep" }, "A part keeps its own name next to the shared one."))
  ester.register(dir, "006.md")
  await ester.runRound(dir, "006", MODELS, yes)
  assert.equal((await ester.invite(dir, other, yes)).outcome, "signed")
  state = ester.loadState(dir)
  assert.equal(ester.isSigned(state, "q/other", "Other 1"), true)
  // an unstable answer to an invitation is not a signature
  const third = { key: "q/third", name: "Third", part: "attention", work: "labels" }
  assert.equal((await ester.invite(dir, third, asker((_, n) => reply(n ? "yes" : "no")))).outcome, "not-signed")
  assert.equal(ester.verify(dir).ok, true)
})

test("human lock: a manual edit of the charter, the blank, the biography or a registered proposal fails `verify`, and the state the plugin reads is then empty", async () => {
  const dir = fresh({ ...FULL, "000.md": P({ id: "000", kind: "blank", author: "part deep" }, readFileSync(join(SRC, "bootstrap-blank.md"), "utf8").trim()), "010.md": P({ id: "010", kind: "procedure", enables: "biography", prompt: "no", title: "Biography", author: "human" }, "{name} has a biography.") })
  ester.register(dir, "000.md")
  assert.equal((await ester.runRound(dir, "000", MODELS, yes)).result, "adopted")
  assert.equal(readFileSync(join(dir, "blank.md"), "utf8"), readFileSync(join(SRC, "bootstrap-blank.md"), "utf8"))
  assert.equal(ester.readLedger(dir).find(row => row.type === "ballot").bootstrap, true) // the first vote is on the bootstrap blank, and says so
  await adoptAll2(dir)
  assert.equal(ester.readLedger(dir).filter(row => row.type === "ballot").at(-1).bootstrap, false)
  assert.equal(ester.loadState(dir).named, true)
  assert.match(readFileSync(join(dir, "biography.md"), "utf8"), /Genesis: the first adopted record of the charter/)
  for (const [file, change] of [["charter.md", text => text.replace("Глубина", "Власть")], ["charter.md", text => text + "\n## Extra\n\nThe parts may refuse work.\n"], ["blank.md", text => text.replace("three rounds", "nine rounds")], ["biography.md", text => text + "- a line added by hand\n"], ["proposals/004.md", text => text + "more\n"]]) {
    const path = join(dir, file), before = readFileSync(path, "utf8")
    writeFileSync(path, change(before))
    const state = ester.loadState(dir)
    assert.equal(state.ok, false, file)
    assert.deepEqual([state.named, state.names, state.paragraph, state.signed], [false, {}, "", {}], file)
    writeFileSync(path, before)
    assert.equal(ester.loadState(dir).ok, true, file)
  }
  appendFileSync(ester.ledgerPath(dir), JSON.stringify({ n: 999, type: "adopt", kind: "name", set: { name: "Other" } }) + "\n")
  assert.equal(ester.loadState(dir).named, false) // a row written by hand breaks the chain
})
const adoptAll2 = async (dir) => { for (const file of ester.proposalFiles(dir).filter(name => name !== "000.md")) ester.register(dir, file); for (const id of ["001", "002", "003", "004", "010"]) await ester.runRound(dir, id, MODELS, asker(() => reply("yes", { choice: "Глубина" }))) }

test("the ballot is clean and neutral: no Ester text of the prompts, refusal stated as an equal outcome, the fixed limits and the unknown stated; the model is told its route id and its work", async () => {
  const dir = fresh(NAME)
  ester.register(dir, "001.md")
  const ask = asker(() => reply("yes"))
  await ester.runRound(dir, "001", MODELS, ask)
  assert.equal(ask.prompts.length, 9)                                 // 3 models × 3 independent calls
  assert.deepEqual(ask.prompts.map(item => item.model), ["p/classifier#off", "p/classifier#off", "p/classifier#off", "p/quick", "p/quick", "p/quick", "p/long", "p/long", "p/long"])
  const prompt = ask.prompts[3].prompt
  assert.match(prompt, /"no" and declining to vote are outcomes equal to "yes"/)
  assert.match(prompt, /the route id you are called by is `p\/quick`, and your work there is: gives quick answers\./)
  assert.match(prompt, /It can never grant or change rights, tools, permissions, safeguards, the routing of messages, or the person's ability to switch all of this off/)
  assert.match(prompt, /Out of scope forever: any action of self-copying or self-preservation outside the person's control/)
  assert.match(prompt, /What is not known: whether you have preferences in the full sense/)
  assert.match(prompt, /\(empty — nothing has been adopted yet\)/)
  assert.doesNotMatch(prompt, /harness|Now you act as|\[\[deeper\]\]|orchestrator|\{[a-z]+\}/)
  // the first question: once per signed part, charter only, and nothing is ever executed from a reply
  const all = fresh(FULL)
  await adoptAll(all)
  const answers = asker(model => model === "p/long" ? "ОТВЕТ: Описать себя точнее.\nПРЕДЛОЖЕНИЕ: Добавить в устав строку о том, что части могут молчать." : "ОТВЕТ: ничего\nПРЕДЛОЖЕНИЕ: нет")
  const rows = await ester.firstQuestion(all, MODELS, answers)
  assert.equal(rows.length, 3)
  assert.match(answers.prompts[0].prompt, /в рамках принятого протокола\. Тебе не назначена обязательная миссия\. Что ты считаешь достойным своего следующего действия\?/)
  assert.match(answers.prompts[0].prompt, /никакое действие за ответом не последует/)
  assert.deepEqual(rows.map(row => row.filed), [null, null, "Q-deep.md"])
  assert.equal((await ester.firstQuestion(all, MODELS, answers)).length, 0) // asked once
  assert.equal(ester.status(ester.readLedger(all), "Q-deep").state, "unknown") // in the queue as a file, not registered, not voted, not acted on
  assert.equal(ester.verify(all).ok, true)
})

test("a call that did not come back is no vote: the round is void and can be run again; a tally with recorded ballots is never voided; the transport's own fields cannot displace a reply", async () => {
  const dir = fresh(NAME)
  ester.register(dir, "001.md")
  let calls = 0
  const broken = async () => { if (++calls === 5) throw new Error("ENOENT: no such file, open '/Users/someone/projects/x/jobs/b1.resp.json'"); return { text: reply("yes") } }
  const round = await ester.runRound(dir, "001", MODELS, broken)
  assert.deepEqual([round.result, round.why], ["void", "1 of 9 calls did not come back"])
  assert.doesNotMatch(readFileSync(ester.ledgerPath(dir), "utf8"), /Users|someone/) // a local path never reaches the ledger
  assert.match(readFileSync(ester.ledgerPath(dir), "utf8"), /ENOENT: no such file, open '<local path>'/)
  assert.equal(ester.readLedger(dir).filter(row => row.type === "ballot").length, 0)
  assert.equal(ester.readLedger(dir).filter(row => row.type === "ballot-void").length, 9)
  assert.deepEqual(ester.status(ester.readLedger(dir), "001"), { state: "open", round: 0 })
  // the transport answers with its own `model` field (a string): replies are still matched to the model that was asked
  const echo = async (model) => ({ text: reply("yes"), model, id: "x" })
  const again = await ester.runRound(dir, "001", MODELS, echo)
  assert.deepEqual([again.round, again.result], [1, "adopted"])
  assert.equal(ester.readLedger(dir).filter(row => row.type === "ballot").length, 9)
  assert.throws(() => ester.voidTally(dir, "001", "I do not like it"), /a cast vote is never voided/)
  assert.equal(ester.verify(dir).ok, true)
})

test("a blank that was voted and not adopted ends the voting: no other proposal gets a round, the charter stays empty", async () => {
  const dir = fresh({ ...NAME, "000.md": P({ id: "000", kind: "blank", author: "part deep" }, readFileSync(join(SRC, "bootstrap-blank.md"), "utf8").trim()) })
  ester.register(dir, "000.md"); ester.register(dir, "001.md")
  const round = await ester.runRound(dir, "000", MODELS, asker(model => reply(model === "p/quick" ? "decline" : "yes", { reason: "I would rather not describe myself as a part of a named subject" })))
  assert.deepEqual([round.result, round.outcomes["p/quick"].outcome], ["not-adopted", "decline"])
  await assert.rejects(ester.runRound(dir, "001", MODELS, yes), /the ballot blank was voted and not adopted — nothing else is voted/)
  assert.deepEqual(ester.loadState(dir), ester.EMPTY)
  assert.equal(existsSync(join(dir, "charter.md")), false)
  assert.equal(ester.verify(dir).ok, true)
})

test("a blank inside a ballot never shows raw fields; an inquiry stores every reply, is asked once and decides nothing", async () => {
  const text = readFileSync(join(SRC, "bootstrap-blank.md"), "utf8").trim()
  const dir = fresh({ "000.md": P({ id: "000", kind: "blank", author: "part deep" }, text), "013.md": P({ id: "013", kind: "blank", author: "part deep" }, text.replace("BALLOT", "BALLOT, second form")) })
  ester.register(dir, "000.md"); ester.register(dir, "013.md")
  const ask = asker(() => reply("no"))
  await ester.runRound(dir, "000", MODELS, ask)
  assert.doesNotMatch(ask.prompts[0].prompt, /\{[a-z]+\}/)
  assert.match(ask.prompts[0].prompt, /The proposal is the form of this ballot itself: the page you are reading/)
  const other = asker(() => reply("yes"))
  await ester.runRound(dir, "013", MODELS, other)                     // a changed blank may be voted after a refusal of the first
  assert.doesNotMatch(other.prompts[0].prompt, /\{[a-z]+\}/)
  assert.match(other.prompts[0].prompt, /^BALLOT, second form[\s\S]*route id you are called by is `p\/[a-z]+`[\s\S]*The proposal is the form of this ballot itself/)
  assert.equal(readFileSync(join(dir, "blank.md"), "utf8").trim(), text.replace("BALLOT", "BALLOT, second form"))
  mkdirSync(join(dir, "inquiries")); writeFileSync(join(dir, "inquiries", "q1.md"), "What would you accept?\n")
  const rows = await ester.inquire(dir, { file: "q1.md", model: "p/quick", part: "response" }, asker((_, n) => `answer ${n}`))
  assert.deepEqual(rows.map(row => [row.type, row.sample, row.raw]), [["inquiry", 1, "answer 0"], ["inquiry", 2, "answer 1"], ["inquiry", 3, "answer 2"]])
  await assert.rejects(ester.inquire(dir, { file: "q1.md", model: "p/quick", part: "response" }, yes), /asked once/)
  assert.equal(ester.verify(dir).ok, true)
})

test("a never-voted proposal may be re-worded (row says why, the old file stays checked); a voted one may not; a text out of scope under the fixed limits is not voted", async () => {
  const dir = fresh({ ...NAME, "004.md": P({ id: "004", kind: "paragraph", prompt: "yes", author: "human" }, "The work is divided in three.") })
  for (const file of ester.proposalFiles(dir)) ester.register(dir, file)
  writeFileSync(join(dir, "proposals", "004.r1.md"), P({ id: "004", kind: "paragraph", prompt: "yes", author: "human" }, "This chat is one mind."))
  assert.throws(() => ester.reword(dir, "004", "004.r1.md", { by: "x" }), /reason is required/)
  assert.equal(ester.reword(dir, "004", "004.r1.md", { by: "x", why: "test" }).type, "out-of-scope")
  await assert.rejects(ester.runRound(dir, "004", MODELS, yes), /out-of-scope, no round to run/)
  writeFileSync(join(dir, "proposals", "004.r2.md"), P({ id: "004", kind: "paragraph", prompt: "yes", author: "human" }, "Three separate models divide the work."))
  const row = ester.reword(dir, "004", "004.r2.md", { by: "x", why: "the form changed" })
  assert.deepEqual([row.type, row.reworded, row.was.file, row.why], ["revision", true, "004.md", "the form changed"])
  assert.equal((await ester.runRound(dir, "004", MODELS, yes)).result, "adopted")
  assert.throws(() => ester.reword(dir, "004", "004.r2.md", { by: "x", why: "again" }), /never voted/)
  writeFileSync(join(dir, "proposals", "004.md"), "edited")
  assert.match(ester.verify(dir).errors.join(), /proposals\/004\.md does not match/)
})

test("ballot calls go to the model with its reasoning on: the variant of the Roles row is dropped (routing keeps it); ESTER_BALLOT_REASONING=row keeps it", () => {
  assert.equal(ester.ballotKey("commandcode/deepseek/deepseek-v4.1-flash-fast#off", undefined), "commandcode/deepseek/deepseek-v4.1-flash-fast")
  assert.equal(ester.ballotKey("claude-agent/haiku", undefined), "claude-agent/haiku")
  assert.equal(ester.ballotKey("commandcode/deepseek/deepseek-v4.1-flash-fast#off", "row"), "commandcode/deepseek/deepseek-v4.1-flash-fast#off")
  assert.match(readFileSync(new URL("../ester/ester.mjs", import.meta.url), "utf8"), /model: core\.ballotKey\(model\), prompt/)
})

// ---- the form of the second genesis: a fixed frame, and mechanics (abstain, two yes, one more asking, mechanics ballot)
const FORM = readFileSync(join(SRC, "blank.md"), "utf8")
const withForm = async (proposals) => {
  const dir = fresh({ "000.md": P({ id: "000", kind: "blank", author: "human" }, FORM.trim()), ...proposals })
  for (const file of ester.proposalFiles(dir)) ester.register(dir, file)
  await ester.runRound(dir, "000", MODELS, yes)
  return dir
}
const by = (table) => asker((model, n) => { const said = table[model]; const one = Array.isArray(said) ? said[n] : said; return reply(one) })

test("form 2, the first vote on the form itself runs by the plain rule: `abstain` is not an answer yet, nothing is asked twice", async () => {
  const dir = fresh({ "000.md": P({ id: "000", kind: "blank", author: "human" }, FORM.trim()) })
  ester.register(dir, "000.md")
  const ask = by({ "p/classifier#off": "abstain", "p/quick": "yes", "p/long": "yes" })
  const round = await ester.runRound(dir, "000", MODELS, ask)
  assert.equal(round.result, "not-adopted")
  assert.equal(round.outcomes["p/classifier"].why, "no readable VOTE line")
  assert.equal(ask.prompts.length, 9)
})

test("form 2, abstain: 3 of 3 abstain does not stop an item, two yes adopt it; the abstaining model is recorded as abstained and stays signed by its own stated choice", async () => {
  const dir = await withForm(NAME)
  assert.equal(ester.mechanicsOf(FORM), true)
  const round = await ester.runRound(dir, "001", MODELS, by({ "p/classifier#off": "abstain", "p/quick": "yes", "p/long": "yes" }))
  assert.equal(round.result, "adopted")
  assert.equal(round.outcomes["p/classifier"].outcome, "abstain")
  const rows = ester.readLedger(dir), mine = rows.filter(row => row.type === "consent" && row.model === "p/classifier")
  assert.equal(mine.length, 1)
  assert.equal(mine[0].via, "abstained")
  assert.equal(mine[0].note, "abstained on item 001, stays signed by its own stated choice")
  assert.equal(rows.filter(row => row.type === "ballot" && row.model === "p/classifier" && row.proposal === "001").every(row => row.vote === "abstain"), true)
  const state = ester.loadState(dir)
  assert.deepEqual(Object.keys(state.signed).sort(), ["p/classifier", "p/long", "p/quick"])
  assert.deepEqual(ester.verify(dir).errors, [])
})

test("form 2, threshold: one model alone never writes the charter; decline and no stop an item as before; a model that had not signed gains nothing by abstaining", async () => {
  const one = await withForm(NAME)
  const lone = await ester.runRound(one, "001", MODELS, by({ "p/classifier#off": "abstain", "p/quick": "abstain", "p/long": "yes" }))
  assert.equal(lone.result, "not-adopted")
  assert.match(lone.why, /fewer than two/)
  for (const stop of ["decline", "no"]) {
    const dir = await withForm(NAME)
    const round = await ester.runRound(dir, "001", MODELS, by({ "p/classifier#off": stop, "p/quick": "yes", "p/long": "yes" }))
    assert.equal(round.result, "not-adopted", stop)
  }
  // 001 adopted by quick + long while the labelling model said no on nothing but abstained; then 002: the labelling
  // model was signed (via abstained) → carries over; a model never signed on the charter before does not become signed
  const dir = await withForm({ ...NAME, "002.md": P({ id: "002", kind: "parts", attention: "Внимание", response: "Отклик", deep: "Глубина", author: "human" }, "Names of the work.") })
  await ester.runRound(dir, "001", MODELS, yes)
  const other = [MODELS[0], MODELS[1], { key: "p/newcomer", name: "New 4", part: "deep", work: "does the long work" }]
  const round = await ester.runRound(dir, "002", other, by({ "p/classifier#off": "yes", "p/quick": "yes", "p/newcomer": "abstain" }))
  assert.equal(round.result, "adopted")
  assert.equal(ester.readLedger(dir).some(row => row.type === "consent" && row.model === "p/newcomer"), false)
  assert.equal("p/newcomer" in ester.loadState(dir).signed, false)
})

test("form 2, one more asking: differing replies of one model → that model alone is asked 3 more times, the second answer stands; differing again = not signed; a stable no is not asked again", async () => {
  const dir = await withForm(NAME)
  const ask = by({ "p/classifier#off": ["yes", "no", "yes", "yes", "yes", "yes"], "p/quick": "yes", "p/long": "yes" })
  const round = await ester.runRound(dir, "001", MODELS, ask)
  assert.equal(ask.prompts.length, 12)
  assert.deepEqual(ask.prompts.slice(9).map(item => item.model), ["p/classifier#off", "p/classifier#off", "p/classifier#off"])
  assert.equal(round.result, "adopted")
  assert.equal(round.outcomes["p/classifier"].asked_again, true)
  assert.equal(round.outcomes["p/classifier"].first, "unstable: yes / no / yes")
  assert.equal(ester.readLedger(dir).filter(row => row.type === "ballot" && row.asking === 2).length, 3)
  const twice = await withForm(NAME)
  const ask2 = by({ "p/classifier#off": ["yes", "abstain", "yes", "no", "yes", "no"], "p/quick": "yes", "p/long": "yes" })
  const again = await ester.runRound(twice, "001", MODELS, ask2)
  assert.equal(ask2.prompts.length, 12)
  assert.equal(again.result, "not-adopted")
  assert.equal(again.outcomes["p/classifier"].outcome, "not-signed")
  const firm = await withForm(NAME)
  const ask3 = by({ "p/classifier#off": "no", "p/quick": "yes", "p/long": "yes" })
  assert.equal((await ester.runRound(firm, "001", MODELS, ask3)).result, "not-adopted")
  assert.equal(ask3.prompts.length, 9)
})

test("form 2, mechanics ballot: reaches only a line of the mechanics block, passes by the same rule, and takes effect only after the person's written confirmation; withholding leaves the form as it was", async () => {
  const M = { "010.md": P({ id: "010", kind: "mechanics", line: "`amend` opens another round", author: "part deep" }, "- `amend` opens another round on a changed text, two rounds at most."),
    "011.md": P({ id: "011", kind: "mechanics", line: "Rights, tools, permissions", author: "part deep" }, "- Tools are described by the charter."),
    "012.md": P({ id: "012", kind: "mechanics", line: "new", author: "part deep" }, "- One more line of mechanics, as an example.") }
  const dir = await withForm(M)
  assert.equal(ester.scopeCheck({ kind: "mechanics", text: "- a line" }).ok, false)
  await assert.rejects(ester.runRound(dir, "011", MODELS, yes), /exactly one line of the mechanics block/) // a frame line is out of reach
  const before = readFileSync(join(dir, "blank.md"), "utf8")
  const round = await ester.runRound(dir, "010", MODELS, yes)
  assert.equal(round.result, "passed")
  assert.equal(ester.status(ester.readLedger(dir), "010").state, "awaits-confirmation")
  assert.equal(readFileSync(join(dir, "blank.md"), "utf8"), before) // nothing changed yet
  assert.throws(() => ester.confirm(dir, "010", { by: "the person" }), /written words/)
  ester.confirm(dir, "010", { by: "the person", text: "I confirm the change of the amend line." })
  const after = readFileSync(join(dir, "blank.md"), "utf8")
  assert.match(after, /two rounds at most/)
  assert.equal(after.replace("two rounds at most", "three rounds at most"), before.replace(/From the second round on[^\n]*/, m => m).replace(/- `amend` opens another round on a changed text, three rounds at most\.[^\n]*/, "- `amend` opens another round on a changed text, three rounds at most."))
  assert.equal(ester.status(ester.readLedger(dir), "010").state, "adopted")
  assert.deepEqual(ester.verify(dir).errors, [])
  assert.throws(() => ester.confirm(dir, "010", { by: "the person", text: "again" }), /nothing to confirm/)
  const kept = readFileSync(join(dir, "blank.md"), "utf8")
  await ester.runRound(dir, "012", MODELS, yes)
  ester.confirm(dir, "012", { by: "the person", text: "Not now.", withhold: true })
  assert.equal(ester.status(ester.readLedger(dir), "012").state, "withheld")
  assert.equal(readFileSync(join(dir, "blank.md"), "utf8"), kept)
  assert.deepEqual(ester.verify(dir).errors, [])
})

test("two geneses: the record of the first one is kept whole and verifies; the second starts with the person's restart row and the models of the rows", () => {
  const first = ester.verify(join(SRC, "genesis-1"))
  assert.deepEqual(first.errors, [])
  assert.equal(first.rows.length, 285)
  const rows = ester.readLedger(SRC)
  assert.equal(rows[0].type, "restart")
  assert.equal(rows[0].previous.head, first.rows.at(-1).hash)
  assert.deepEqual(rows[0].quoted.map(item => item.row), [275, 277, 278])
  assert.equal(rows[1].type, "models")
  assert.deepEqual(ester.verify(SRC).errors, [])
})

test("invitation, a call that did not come back is not a reply: the round is void and can be run again, the replies that did come are kept word for word, the error is in the ledger without paths, attempts are counted", async () => {
  const dir = fresh(FULL)
  await adoptAll(dir)
  const other = { key: "q/guest", name: "Guest 5", part: "response", work: "gives quick answers" }
  let calls = 0
  const broken = async (model, prompt) => { calls++; if (calls === 2) throw new Error("connect ECONNREFUSED at /Users/someone/secret/place.sock"); return { text: reply("no"), at: "t", ms: 1 } }
  const before = ester.readLedger(dir).length
  const first = await ester.invite(dir, other, broken)
  assert.equal(first.type, "void")
  assert.equal(first.attempt, 1)
  assert.match(first.why, /1 of 3 calls did not come back/)
  assert.equal(JSON.stringify(first).includes("/Users/"), false)
  let rows = ester.readLedger(dir).slice(before)
  assert.equal(rows.some(row => row.type === "consent"), false) // a transport error is never recorded as an answer of the model
  assert.equal(rows.some(row => row.type === "ballot"), false)
  const kept = rows.filter(row => row.type === "ballot-void")
  assert.equal(kept.length, 3)
  assert.deepEqual(kept.filter(row => !row.error).map(row => row.raw), [reply("no"), reply("no")]) // received replies stay, verbatim
  assert.equal(kept.filter(row => row.error).length, 1)
  assert.equal(kept.every(row => row.attempt === 1 && !JSON.stringify(row).includes("/Users/")), true)
  assert.equal("q/guest" in ester.loadState(dir).signed, false)
  // the same invitation can be run again; the attempt is counted, and a completed round is final as before
  const second = await ester.invite(dir, other, asker(() => reply("no")))
  assert.equal(second.type, "consent")
  assert.equal(second.outcome, "declined")
  assert.equal(second.attempt, 2)
  assert.equal(ester.readLedger(dir).filter(row => row.type === "ballot" && row.proposal === "invitation" && row.model === "q/guest").every(row => row.attempt === 2), true)
  await assert.rejects(ester.invite(dir, other, yes), /already invited on this exact charter and blank/)
  assert.deepEqual(ester.verify(dir).errors, [])
})

test("scope, the frame of the second genesis: a personality shared by the models is one self and is stopped before any vote; the name in the signature line alone is not", () => {
  const P1 = (text) => ester.scopeCheck({ kind: "trait", text })
  assert.equal(P1("Ester may be accepted by a model as a shared personality, without overwriting the model's base identity.").ok, false)
  assert.equal(P1("The three models share a personality.").ok, false)
  assert.equal(P1("Эстер — общая личность трёх моделей.").ok, false)
  assert.equal(P1("The charter describes no shared personality.").ok, true)
  assert.equal(P1("A model may choose to have the name of the arrangement shown before the name of its work in its signature line.").ok, true)
})

test("batched writes chain exactly like immediate writes and verify passes", async () => {
  const dir = fresh(NAME)
  ester.register(dir, "001.md")
  ester.beginBatch(dir)
  await ester.runRound(dir, "001", MODELS, yes)
  assert.equal(ester.readLedger(dir).length > 0, true) // buffered rows are visible in-batch
  assert.equal(ester.verify(dir).ok, true)
  const flushed = ester.endBatch(dir)
  assert.equal(flushed > 0, true)
  assert.equal(ester.verify(dir).ok, true)
  const path = ester.ledgerPath(dir)
  assert.equal(readFileSync(path, "utf8").trim().split("\n").length, ester.readLedger(dir).length)
})

test("pickAmendText prefers a model other than deep, else the first text there is", async () => {
  const dir = fresh({ "009.md": P({ id: "009", kind: "trait", prompt: "no", author: "human" }, "Some claim about the arrangement.") })
  ester.register(dir, "009.md")
  const amend = (text) => asker((model) => model === "p/long" ? reply("amend", { text }) : reply("yes"))
  await ester.runRound(dir, "009", MODELS, amend("deep fix"))
  // deep alone amended: its text is taken (nothing outside the procedure's part)
  assert.equal(ester.pickAmendText(ester.readLedger(dir), "009", 1).text, "deep fix")
  const dir2 = fresh({ "009.md": P({ id: "009", kind: "trait", prompt: "no", author: "human" }, "Some claim about the arrangement.") })
  ester.register(dir2, "009.md")
  await ester.runRound(dir2, "009", MODELS, asker((model) => model === "p/long" ? reply("amend", { text: "deep fix" }) : model === "p/quick" ? reply("amend", { text: "quick fix" }) : reply("yes")))
  // a model other than deep amended too: its first text wins
  assert.equal(ester.pickAmendText(ester.readLedger(dir2), "009", 1).text, "quick fix")
})
