// Node 22+. See portable-invite.md. Never modifies the source ledger.
import assert from "node:assert/strict"
import { randomUUID, sign, verify, createPrivateKey, createPublicKey } from "node:crypto"
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as core from "../plugins/ester-core.mjs"

const [cmd, file, ...args] = process.argv.slice(2)
const dir = process.env.ESTER_DIR || fileURLToPath(new URL("../ester/", import.meta.url))
const read = path => readFileSync(path, "utf8")
const json = path => JSON.parse(read(path))
const bytes = obj => Buffer.from(JSON.stringify(obj))
const emit = obj => console.log(JSON.stringify(obj, null, 2))
const data = json(file)

function issue(model, nonce) {
  const { key, name, part, work } = model
  assert.match(key, /^[\w.-]+\/[\w./:-]+$/)
  assert.ok(["attention", "response", "deep"].includes(part))
  for (const field of [name, work]) assert.ok(typeof field === "string" && field.trim())
  assert.match(nonce, /^[a-f0-9-]{36}$/)
  const rows = core.readLedger(dir)
  assert.deepEqual(core.verifyChain(rows), [])
  const can = core.canInvite(rows, key)
  assert.ok(can.ok, can.why)
  const blank = read(join(dir, "blank.md"))
  const charter = core.renderCharter(rows)
  assert.equal(core.sha256(blank), can.blank)
  assert.equal(read(join(dir, "charter.md")), charter)
  const prompt = core.fillBlank(blank, {
    proposal: core.INVITATION(core.adopted(rows).names), charter, model: key, role: work
  })
  return { version: 1, nonce, head: rows.at(-1).hash, charter: can.charter,
    blank: can.blank, model: { key, name, part, work }, count: core.SAMPLES, prompt }
}

async function askOpenAI(request) {
  assert.ok(process.env.OPENAI_API_KEY, "Missing OPENAI_API_KEY")
  const route = request.model.key
  assert.match(route, /^openai\/[\w.-]+$/)
  const model = route.slice(7)
  const at = new Date().toISOString()
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST", signal: AbortSignal.timeout(240000),
    headers: { Authorization: "Bearer " + process.env.OPENAI_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ model, input: request.prompt, tools: [], store: false })
  })
  assert.ok(response.ok, "OpenAI HTTP " + response.status)
  const body = await response.json()
  assert.equal(body.status, "completed")
  assert.equal(body.model, model, "Use an exact model ID, not an alias")
  const text = body.output.filter(x => x.type === "message")
    .flatMap(x => x.content).map(x => x.text ?? x.refusal ?? "").join("")
  return { id: body.id, at, ms: Date.now() - Date.parse(at), text }
}

function checkReplies(replies) {
  assert.equal(replies.length, core.SAMPLES)
  assert.equal(new Set(replies.map(r => r.id)).size, core.SAMPLES)
  for (const r of replies) {
    assert.ok(typeof r.id === "string" && r.id.length && Number.isFinite(Date.parse(r.at)))
    assert.ok(Number.isSafeInteger(r.ms) && r.ms >= 0)
    assert.ok(typeof r.text === "string" && r.text.trim(), "No reply")
  }
}

if (cmd === "issue") {
  const request = issue(data, randomUUID())
  console.error("Request SHA-256:", core.sha256(JSON.stringify(request)))
  emit(request)
} else if (cmd === "run") {
  // Run on the executor with a request digest received via a trusted channel.
  assert.equal(core.sha256(JSON.stringify(data)), args[0], "Unexpected request")
  assert.equal(data.count, core.SAMPLES)
  const key = createPrivateKey(read(args[1]))
  assert.equal(key.asymmetricKeyType, "ed25519")
  const replies = await Promise.all(Array.from({ length: core.SAMPLES }, () => askOpenAI(data)))
  checkReplies(replies)
  const payload = { request: args[0], replies }
  emit({ payload, signature: sign(null, bytes(payload), key).toString("base64") })
} else if (cmd === "stage") {
  const [modelFile, receipt, publicKey, target] = args
  assert.deepEqual(data, issue(json(modelFile), data.nonce))
  const { payload, signature } = json(receipt)
  const key = createPublicKey(read(publicKey))
  assert.equal(key.asymmetricKeyType, "ed25519")
  assert.ok(verify(null, bytes(payload), key, Buffer.from(signature, "base64")), "Bad signature")
  assert.equal(payload.request, core.sha256(JSON.stringify(data)), "Wrong request")
  checkReplies(payload.replies)
  mkdirSync(target, { mode: 0o700 })
  for (const name of ["ledger.jsonl", "blank.md", "charter.md"])
    copyFileSync(join(dir, name), join(target, name))
  const before = core.readLedger(target)
  assert.equal(before.at(-1).hash, data.head)
  assert.deepEqual(core.verifyChain(before), [])
  const prompts = []
  const result = await core.invite(target, data.model, async (route, prompt) => {
    const { text, at, ms } = payload.replies[prompts.length]
    prompts.push({ route, prompt })
    return { text, at, ms }
  })
  assert.deepEqual(prompts, Array.from({ length: core.SAMPLES }, () => ({ route: data.model.key, prompt: data.prompt })))
  assert.deepEqual(core.verifyChain(core.readLedger(target)), [])
  writeFileSync(join(target, "evidence.json"), bytes({ request: data, payload, signature }))
  emit({ candidate: target, outcome: result.outcome, model: result.model })
} else throw Error("Expected issue, run or stage")
