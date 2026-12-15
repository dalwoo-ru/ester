import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { rig, sleep } from "./gate-rig.mjs"

// c26 P2 journal-v2 writer + report: confSrc on the decision row, journal write-error counter,
// outcome tokens in reader shape, and the --days 7 report printing confSrc/shadowVerdict/outcome-loss.

test("journal-v2: confSrc distinguishes classifier confidence from a rule's synthetic conf=1", async () => {
  const gate = await rig({})
  await gate.send("human", "что такое mutex?")
  assert.equal(gate.decisions()[0].confSrc, "classifier")
  assert.equal(gate.decisions()[0].conf, 0.95)
  gate.stop()
})

test("journal-v2: unwritable journal counts failed appends and surfaces the counter on the next successful row", async () => {
  const blocked = join(mkdtempSync(join(tmpdir(), "gate-v2-")), "blocked")
  writeFileSync(blocked, "not a dir\n") // GATE_DIR points at a regular file: every append fails ENOTDIR
  const gate = await rig({ dir: blocked })
  await gate.send("human", "что такое mutex?") // must not throw: the hook swallows, the counter counts
  assert.equal(existsSync(join(blocked, "decisions.jsonl")), false)
  rmSync(blocked); mkdirSync(blocked) // journal writable again
  await gate.send("human", "что такое mutex?")
  assert.ok(gate.ledger().some(row => (row.journalWriteErrors ?? 0) >= 1), "counter surfaced on a successful row, not silently swallowed")
  gate.stop()
})

test("journal-v2: the outcome row is enriched with the turn tokens (reader shape), end/wallMs preserved", async () => {
  const gate = await rig({ history: [{ type: "assistant", tokens: { input: 100, output: 10, cache: { read: 5, write: 7 } } }] })
  await gate.turn("human", "что такое mutex?")
  await sleep(30)
  const enriched = gate.ledger().filter(row => row.at === "outcome").find(row => row.tokens)
  assert.ok(enriched, "enriched outcome row written by measure()")
  assert.deepEqual(enriched.tokens, { input: 100, output: 10, cacheRead: 5, cacheWrite: 7 })
  assert.equal(enriched.end, "succeeded")
  assert.equal(typeof enriched.wallMs, "number")
  assert.equal(enriched.id, gate.decisions().at(-1).id)
  gate.stop()
})

test("journal-v2 report: confSrc mix, shadowVerdict coverage, outcome-loss line, numeric tokens-by-route", () => {
  const ts = Date.now()
  const rows = [
    { ts, at: "decision", id: "d1", route: "deep", source: "rule:busy", conf: 1, confSrc: "rule:busy", verdict: null, reasons: ["busy"], text: "busy q", sessionID: "s" },
    { ts, at: "shadow-verdict", id: "d1", sessionID: "s", hard: "busy", verdict: { k: "q", d: "e", rw: 0, c: 0.95 }, shadowVerdict: { k: "q", d: "e", rw: 0, c: 0.95 }, shadowRoute: "direct" },
    { ts, at: "decision", id: "d2", route: "direct", source: "model", conf: 0.95, confSrc: "classifier", verdict: { k: "q", d: "e", rw: 0, c: 0.95 }, reasons: ["easy"], text: "light q", sessionID: "s" },
    { ts, at: "outcome", id: "d2", route: "direct", end: "succeeded", wallMs: 1000, tokens: { input: 100, output: 10, cacheRead: 5, cacheWrite: 7 } },
    { ts, at: "decision", id: "d3", route: "deep", source: "model", conf: 0.9, verdict: { k: "t", d: "h", rw: 1, c: 0.9 }, reasons: ["model-d=h"], text: "hard task", sessionID: "s" },
  ]
  const file = join(mkdtempSync(join(tmpdir(), "gate-report-")), "decisions.jsonl")
  writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n")
  const out = spawnSync("node", [new URL("../tools/gate-report.mjs", import.meta.url).pathname, "--days", "7", file], { encoding: "utf8" })
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /confSrc rule:busy: 1/)
  assert.match(out.stdout, /confSrc classifier: 2/) // d2 stored + d3 derived from its verdict (legacy row)
  assert.match(out.stdout, /shadowVerdict: 1 shadow rows; hard\/no-verdict coverage 1\/1/)
  assert.match(out.stdout, /outcome-loss: 2 \(66\.7%\)/)
  assert.match(out.stdout, /122 total tokens/)
  assert.match(out.stdout, /- direct: 1s/)
})
