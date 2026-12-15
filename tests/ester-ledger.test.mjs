import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import * as core from "../plugins/ester-core.mjs"

// 2026-12-15 review: no lock on the ledger, batching only in the public copy (live `round` called a missing
// beginBatch), mechanics in blank.md vs constants in code never compared.
const dir = () => mkdtempSync(join(realpathSync(tmpdir()), "ester-ledger-"))

test("batch: rows are chained exactly as immediate writes, visible before the flush, one write at the end", () => {
  const a = dir(), b = dir()
  const now = () => "2026-12-15T00:00:00.000Z"
  for (const n of [1, 2, 3]) core.append(a, { type: "note", text: `t${n}` }, now)
  core.beginBatch(b)
  for (const n of [1, 2, 3]) core.append(b, { type: "note", text: `t${n}` }, now)
  assert.equal(core.readLedger(b).length, 3, "pending rows are read back inside the batch")
  assert.equal(existsSync(join(b, "ledger.jsonl")), false, "nothing written before endBatch")
  assert.ok(existsSync(join(b, "ledger.lock")), "the batch holds the lock")
  assert.equal(core.endBatch(b), 3)
  assert.equal(existsSync(join(b, "ledger.lock")), false, "lock released")
  assert.equal(readFileSync(join(b, "ledger.jsonl"), "utf8"), readFileSync(join(a, "ledger.jsonl"), "utf8"))
  assert.deepEqual(core.verifyChain(core.readLedger(b)), [])
})

test("lock: a stale lock (dead pid) is taken over; a live foreign holder makes the write fail loudly, chain untouched", () => {
  const d = dir()
  writeFileSync(join(d, "ledger.lock"), "999999")
  core.append(d, { type: "note", text: "after stale" })
  assert.equal(core.readLedger(d).length, 1)
  writeFileSync(join(d, "ledger.lock"), String(process.ppid)) // the test runner's parent: alive, not us
  process.env.ESTER_LOCK_WAIT_MS = "200"
  try {
    assert.throws(() => core.append(d, { type: "note", text: "blocked" }), /being written by process/)
  } finally { delete process.env.ESTER_LOCK_WAIT_MS }
  assert.equal(core.readLedger(d).length, 1)
  assert.deepEqual(core.verifyChain(core.readLedger(d)), [])
})

test("adopted ballot mechanics agree with the code constants (change one → change the other)", () => {
  const blank = readFileSync(new URL("../ester/blank.md", import.meta.url), "utf8")
  const mech = blank.slice(blank.indexOf("THE MECHANICS ("))
  const words = { 3: "three" }
  assert.match(mech, new RegExp(`goes to each of the three models ${words[core.SAMPLES]} times`), "SAMPLES")
  assert.match(mech, new RegExp(`${words[core.MAX_ROUNDS]} rounds at most`), "MAX_ROUNDS")
  const listed = /There are \w+ answers: ([^.]+)\./.exec(mech)[1].replace(/ and /, ", ").split(/,\s*/).map(x => x.trim())
  assert.deepEqual(listed.filter(v => v !== "abstain"), [...core.VOTES], "VOTES (+ abstain, handled by the mechanics path)")
  assert.match(mech, /at least two models vote yes/, "tally: ≥2 yes among models that did not abstain")
  assert.match(String(core.tally), /list\.length >= \(mechanics \? 2 : 3\)/, "tally code still requires two under mechanics")
})
