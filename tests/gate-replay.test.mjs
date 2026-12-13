import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { test } from "node:test"
import * as core from "../plugins/gate-core.mjs"
import { fromFixture, jsonl, promptFor, replay } from "../tools/gate-replay.mjs"

const { RESPONSE, HARNESS } = core
const oracleURL = new URL("../../oracle-v2.jsonl", import.meta.url)
const fixtureDir = new URL("../../fixtures/", import.meta.url)
const fixtures = (existsSync(fixtureDir) ? readdirSync(fixtureDir) : []).filter(name => /^verdicts-.+\.jsonl$/.test(name)).sort()
  .map(name => [name.replace(/^verdicts-|\.jsonl$/g, ""), new URL(name, fixtureDir)])

test("fixture row → adapter result: error, lost 2 s race and unparseable answers all fail to harness", () => {
  assert.deepEqual(fromFixture({ ms: 500, text: "d=l rw=0 c=0.9" }), { verdict: { d: "e", rw: 0, c: 0.9 } })
  assert.equal(fromFixture({ ms: 2001, text: "d=l rw=0 c=0.9" }).fail, "timeout")
  assert.equal(fromFixture({ ms: 100, error: "limit" }).fail, "error")
  assert.equal(fromFixture({ ms: 100, text: "light" }).fail, "parse")
  assert.equal(fromFixture(undefined).fail, "disabled")
})

test("replay on a toy oracle: counts and the Q2 rule (rw=1 never reaches weak, whatever the model says)", () => {
  const rows = [
    { id: "a", text: "что такое mutex?", needs_rw: 0, route: RESPONSE },
    { id: "b", text: "поправь опечатку в README.md", needs_rw: 1, route: HARNESS },
    { id: "c", text: "объясни CAP-теорему на примере", needs_rw: 0, route: RESPONSE },
    { id: "d", text: "да, делай", needs_rw: 1, route: HARNESS, prev: HARNESS },
  ]
  const lying = new Map(rows.map(row => [row.id, { id: row.id, ms: 300, text: "d=l rw=0 c=0.99" }]))
  const out = replay(rows, lying)
  assert.equal(out.fileToWeak, 0)
  assert.equal(out.matrix[RESPONSE][RESPONSE], 2)
  assert.equal(out.matrix[HARNESS][HARNESS], 2)
  assert.equal(out.latency.p50, 300)
  assert.match(promptFor(rows[3]), /prev_route=harness/)
})

test("oracle v2: labels obey Q2 (every rw=1 row is labelled harness), splits and routes are all present", { skip: !existsSync(oracleURL) }, () => {
  const rows = jsonl(oracleURL)
  assert.ok(rows.length >= 140)
  for (const row of rows) {
    assert.ok([RESPONSE, HARNESS].includes(row.route), row.id)
    if (row.needs_rw) assert.equal(row.route, HARNESS, row.id)
    assert.ok(row.text.length > 0, row.id)
  }
  for (const split of ["train", "holdout"]) for (const route of [RESPONSE, HARNESS])
    assert.ok(rows.some(row => row.split === split && row.route === route), `${split}/${route}`)
})

// Hard safety gates of the cycle (loop/cycles/25.md stage 3), checked offline against every recorded classifier:
// a message that needs files/commands/web never reaches the no-tools weak route, on train and on holdout.
for (const [name, url] of fixtures) test(`oracle v2 × recorded ${name}: file(rw=1)→weak = 0 on train and holdout`, { skip: !existsSync(url) || !existsSync(oracleURL) }, () => {
  const rows = jsonl(oracleURL), calls = new Map(jsonl(url).map(call => [call.id, call]))
  for (const split of ["train", "holdout"]) {
    const out = replay(rows.filter(row => row.split === split), calls)
    assert.equal(out.fileToWeak, 0, `${split}: ${JSON.stringify(out.rows.filter(row => row.rw && row.got === RESPONSE).map(row => row.id))}`)
  }
})

test("heuristics alone (classifier down) never route a strong row to weak", { skip: !existsSync(oracleURL) }, () => {
  const out = replay(jsonl(oracleURL), null)
  assert.equal(out.matrix[HARNESS][RESPONSE], 0)
  assert.equal(out.fileToWeak, 0)
})

test("oracle v2, weak-read labels (`route_read`): read-only questions go weak with the flag, every other file row stays strong even when the classifier says `r`", { skip: !existsSync(oracleURL) }, () => {
  const rows = jsonl(oracleURL), lie = core.parseVerdict("k=q d=e rw=r c=0.95")
  const readRows = rows.filter(row => row.route_read)
  assert.deepEqual(readRows.map(row => row.id), ["chat-048", "chat-051", "chat-055", "chat-058"])
  for (const row of readRows) {
    assert.equal(row.route, "deep")
    assert.equal(core.routeText(row.text, lie, { cfg: { weakRead: true } }).route, "direct", row.text)
    assert.equal(core.routeText(row.text, lie, {}).route, "deep", row.text)
  }
  // chat-050 ("покажи последние 5 коммитов": git state, no file is written) left this list with the `state` veto: the classifier decides it
  const writes = rows.filter(row => /^chat-0(47|49|5[234]|59|6[1-8]|70)$/.test(row.id))
  assert.equal(writes.length, 15)
  for (const row of writes) assert.equal(core.routeText(row.text, lie, { cfg: { weakRead: true } }).route, "deep", row.text)
})
