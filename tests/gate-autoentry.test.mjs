import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { pathToFileURL, fileURLToPath } from "node:url"

// The gate plugin lives only in ~/.config/opencode (no harness copy): load the live file, stub the host ctx.
// Bug (live, 2026-12-14): the picker entry `claude-agent/auto` came from the provider plugin with
// `hidden: true`, so the catalog marks it `status: "deprecated"`; the desktop UI drops deprecated models
// from the resolvable list, so the current model of an `auto` session reads `auto (unavailable)`.
// The gate's model transform already forces the chosen `auto` entry's placement (enabled off everywhere
// else); it must also force the chosen entry back to `active`.
const LIVE = fileURLToPath(new URL("../plugins", import.meta.url)) // repo copy; deploy-check.sh proves it equals live
const temp = mkdtempSync(join(realpathSync(tmpdir()), "gate-autoentry-"))
mkdirSync(join(temp, "plugins")); mkdirSync(join(temp, "agents"))
writeFileSync(join(temp, "agents", "orchestrate.md"), readFileSync(`${LIVE}/../agents/orchestrate.md`, "utf8"))
const source = readFileSync(`${LIVE}/gate.ts`, "utf8")
  .replace('import { Plugin } from "@opencode/plugin"', "const Plugin = { define: value => value }")
  .replace('"./gate-core.mjs"', JSON.stringify(pathToFileURL(`${LIVE}/gate-core.mjs`).href))
  .replace('"./ester-core.mjs"', JSON.stringify(pathToFileURL(`${LIVE}/ester-core.mjs`).href))
const pluginPath = join(temp, "plugins", "gate.ts")
writeFileSync(pluginPath, source)
const { default: plugin } = await import(pathToFileURL(pluginPath))

test("auto entry: the chosen provider's `auto` model is forced active in the catalog transform, the others stay disabled", async () => {
  for (const name of ["GATE_HOME_ROW", "GATE_DEFAULT_AGENT", "GATE_MODELS", "GATE_RIG", "GATE_TEST_WEAK", "GATE_FAKE_FILE", "GATE_WEAK_READ", "GATE_RESPONSE_READ"]) delete process.env[name]
  process.env.GATE_MODE = "enforce"
  process.env.GATE_DIR = join(temp, "gate")
  const catalog = [
    { providerID: "claude-agent", id: "auto", name: "Auto", enabled: true, status: "deprecated" },
    { providerID: "opencode-go", id: "auto", name: "Auto", enabled: true, status: "deprecated" },
    { providerID: "claude-agent", id: "sonnet", name: "Sonnet 5.5", enabled: true, status: "active" },
  ]
  const transforms = []
  let reloads = 0
  const stop = await plugin.setup({
    location: { directory: temp },
    agent: {
      transform: async fn => fn({ get: () => ({ system: "ORCHESTRATE PROMPT", permissions: [] }), update: () => {} }),
      get: async ({ agentID }) => ({ data: { id: agentID, model: { providerID: "claude-agent", id: "auto" } } }),
      list: async () => ({ data: [{ id: "depth", model: { providerID: "claude-agent", id: "sonnet" } }] }),
    },
    model: {
      transform: async fn => { transforms.push(fn) },
      reload: async () => { reloads++ },
      list: async () => ({ data: catalog }),
      default: async () => ({ data: { providerID: "claude-agent", id: "auto" } }),
    },
    provider: { get: async ({ providerID }) => ({ id: providerID }) },
    integration: { list: async () => ({ data: [] }) },
    experimental: { generate: { text: async () => ({ text: "d=h rw=1 c=0.9" }) } },
    session: { hook: async () => {}, get: async () => { throw new Error("no session") } },
    command: { transform: async () => {} },
    event: { subscribe: ({ signal } = {}) => (async function* () { while (!signal?.aborted) await new Promise(r => setTimeout(r, 50)) })() },
  })
  try {
    // placeAuto runs on the 3 s timer: it reads the depth row, sets the auto provider, reloads the catalog.
    await new Promise(resolve => setTimeout(resolve, 3300))
    assert.ok(reloads >= 1, "placeAuto reloaded the catalog")
    assert.equal(transforms.length, 1, "one model transform registered")
    const byKey = new Map(catalog.map(model => [`${model.providerID}/${model.id}`, { ...model }]))
    const editor = {
      list: () => [...byKey.values()],
      update: (providerID, id, edit) => edit(byKey.get(`${providerID}/${id}`)),
    }
    for (const fn of transforms) fn(editor)
    assert.equal(byKey.get("claude-agent/auto").status, "active", "chosen auto entry must not stay deprecated")
    assert.equal(byKey.get("claude-agent/auto").enabled, true, "chosen auto entry stays enabled")
    assert.equal(byKey.get("opencode-go/auto").enabled, false, "other auto entries stay disabled")
    assert.equal(byKey.get("claude-agent/sonnet").status, "active", "concrete models untouched")
  } finally {
    stop?.()
  }
})
