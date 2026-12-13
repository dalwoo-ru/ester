import test from "node:test"
import assert from "node:assert/strict"
import { generateKeyPairSync, hash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

test("portable invitation uses isolated calls and stages only verified replies", t => {
  const cwd = mkdtempSync(join(tmpdir(), "ester-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const cli = fileURLToPath(new URL("../tools/portable-invite.mjs", import.meta.url))
  const save = (name, value) => writeFileSync(join(cwd, name), value)
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  save("secret", privateKey.export({ format: "pem", type: "pkcs8" }))
  save("public", publicKey.export({ format: "pem", type: "spki" }))
  save("model", JSON.stringify({ key: "openai/test-only", name: "Fixture", part: "deep", work: "long work" }))
  save("mock.mjs", `
    import assert from "node:assert/strict"
    let n = 0
    globalThis.fetch = async (url, opts) => {
      const {model, input, tools, store} = JSON.parse(opts.body)
      assert.equal(model, "test-only")
      assert.equal(typeof input, "string")
      assert.deepEqual(tools, [])
      assert.equal(store, false)
      const id = String(++n)
      if (process.env.VOTE === "offline") throw Error("Offline")
      const text = "VOTE: " + process.env.VOTE + "\\nREASON: This synthetic fixture only exercises the invitation parser and does not represent a model."
      return { ok: true, json: async () => ({ model, id, status: "completed",
        output: [{ type: "message", content: [{text}] }] }) }
    }
  `)
  const run = (args, vote = "yes", dir = fileURLToPath(new URL("../ester/", import.meta.url))) =>
    spawnSync(process.execPath, ["--import", "./mock.mjs", cli, ...args], {
      cwd, encoding: "utf8", env: { OPENAI_API_KEY: "fixture", VOTE: vote, ESTER_DIR: dir }
    })
  const ok = result => {
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  const request = JSON.stringify(ok(run(["issue", "model"])))
  save("request", request)
  const execute = ["run", "request", hash("sha256", request), "secret"]
  const stage = ["stage", "request", "model", "receipt", "public"]
  assert.match(run(execute, "offline").stderr, /Offline/)
  for (const [vote, expected] of [["yes","signed"], ["no","declined"]]) {
    const receipt = ok(run(execute, vote))
    save("receipt", JSON.stringify(receipt))
    assert.equal(ok(run([...stage, vote])).outcome, expected)
    receipt.payload.replies[0].text += " changed"
    save("receipt", JSON.stringify(receipt))
    assert.match(run([...stage, "bad"]).stderr, /Bad signature/)
    assert.equal(existsSync(join(cwd, "bad")), false)
  }
  const evidence = JSON.parse(readFileSync(join(cwd, "yes/evidence.json")))
  save("receipt", JSON.stringify(evidence))
  assert.match(run([...stage, "replay"], "yes", join(cwd, "yes")).stderr, /already signed/)
})
