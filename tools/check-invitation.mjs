// Node 22+. Run node tools/check-invitation.mjs [provider/model]
// A partial checkout needs this file, plugins/ester-core.mjs and ester/{ledger.jsonl,
// charter.md,blank.md,stamps/head-*.txt,stamps/head-*.txt.ots} from the same commit.
// Read-only. For proposal files run ester.mjs verify on a full snapshot.
// For Bitcoin attestations use ots upgrade and ots verify as in ester/README.md.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"
import { adopted, canInvite, readLedger, renderCharter, sha256, verifyChain } from "../plugins/ester-core.mjs"

const dir = new URL("../ester/", import.meta.url)
const read = file => readFileSync(new URL(file, dir))
const rows = readLedger(fileURLToPath(dir))
assert.deepEqual(verifyChain(rows), [])
const charter = renderCharter(rows)
assert.ok(charter, "Empty charter")
assert.equal(read("charter.md").toString(), charter, "Charter differs from ledger")
assert.equal(sha256(charter), rows.findLast(r => r.type === "charter")?.sha256)
assert.equal(sha256(read("blank.md").toString()), adopted(rows).blank, "Ballot blank differs from ledger")

// OpenTimestamps detached proof v1 magic, version and SHA-256 operation.
const header = Buffer.from("004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e892940108", "hex")
const stamps = rows.filter(r => r.type === "timestamp")
assert.ok(stamps.length, "No timestamp references")
const pendingStamps = []
for (const { n, row, head, file } of stamps) {
  assert.ok(Number.isSafeInteger(row) && row > 0 && row < n)
  assert.equal(rows[row - 1].hash, head)
  const name = "stamps/head-" + row + ".txt"
  const line = head + "\n"
  assert.equal(read(name).toString(), line)
  // A digest kept for later stamping (no ots client at the time, as the ledger row says): the row names the .txt
  // itself. That is pending, not an error; the head is then protected by the hash chain and git history only.
  if (file === name) { pendingStamps.push(row); continue }
  assert.equal(file, name + ".ots")
  const proof = read(file)
  const prefix = Buffer.concat([header, Buffer.from(sha256(line), "hex")])
  assert.ok(proof.length > prefix.length && proof.subarray(0, prefix.length).equals(prefix),
    file + " has an unsupported header or mismatched digest")
}
const stamped = stamps.filter(s => !pendingStamps.includes(s.row))
const latest = stamped.length ? Math.max(...stamped.map(s => s.row)) : 0
if (pendingStamps.length) console.log("Digests kept for later OTS stamping (no proof yet), rows:", pendingStamps.join(", "))
console.log("Ledger rows:", rows.length, "head:", rows.at(-1).hash)
console.log("Charter SHA-256:", sha256(charter))
console.log("Latest matching OTS digest at row", latest, "later rows:", rows.length - latest)
console.log("Bitcoin attestations and archive completion have not been verified.")
for (const r of rows.filter(r => r.type === "mirror"))
  console.log("Archive request as recorded:", r.id, r.save_task_status)
const route = process.argv[2]
if (route) {
  assert.match(route, /^[^/\s]+\/\S+$/)
  const result = canInvite(rows, route)
  console.log("Ledger eligibility only (role and transport unchecked):", result.ok ? "eligible" : result.why)
  if (!result.ok) process.exitCode = 2
}
