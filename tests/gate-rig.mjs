// Shared fake-`ctx` rig for the gate tests: loads plugins/gate.ts with the OpenCode import stubbed, no network, no OpenCode.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const temp = mkdtempSync(join(realpathSync(tmpdir()), "gate-test-"))
const coreURL = new URL("../plugins/gate-core.mjs", import.meta.url).href
const source = readFileSync(new URL("../plugins/gate.ts", import.meta.url), "utf8")
  .replace('import { Plugin } from "@opencode/plugin"', "const Plugin = { define: value => value }")
  .replace('"./gate-core.mjs"', JSON.stringify(coreURL))
  .replace('"./ester-core.mjs"', JSON.stringify(new URL("../plugins/ester-core.mjs", import.meta.url).href))
mkdirSync(join(temp, "plugins")); mkdirSync(join(temp, "agents")) // same layout as the config dir: the plugin reads ../agents/orchestrate.md
writeFileSync(join(temp, "agents", "orchestrate.md"), readFileSync(new URL("../agents/orchestrate.md", import.meta.url), "utf8"))
const pluginPath = join(temp, "plugins", "gate.ts")
writeFileSync(pluginPath, source)
const { default: plugin } = await import(pathToFileURL(pluginPath))
export const core = await import(coreURL)
export const DEPTH = { providerID: "claude-agent", id: "claude-fable-5-2[1m]", variant: "default" }
// what the server reports as its default model (`ctx.model.default()` answers { location, data })
export const DEPTH_DEFAULT = { providerID: "claude-agent", id: "claude-fable-5-2[1m]" }
export const RESPONSE_MODEL = { providerID: "claude-agent", id: "haiku" }
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let serial = 0

// classifier: (prompt, signal) → string | Promise<string>; default = light, no rw, sure
export const ESTER_FIXTURE = { ok: true, named: true, names: { name: "Эстер", attention: "Внимание", response: "Отклик", deep: "Замысел" }, paragraph: "This chat is handled by an arrangement called Эстер.", signed: "*", everParts: ["Отклик", "Замысел"], charter: "fixture" }
export const rig = async ({ ester, mode = "enforce", classifier: attention = () => "d=l rw=0 c=0.95", agentModel, roles = {}, permissions = {},
  dir = mkdtempSync(join(temp, "state-")), sessions = { human: { agent: "auto" } }, history = [], switchAgentFails = false, switchModelFails = false, pausedRoutes = [], models, defaultAgent, catalog, ctxCap, defaultModel = DEPTH_DEFAULT, items = {}, noCreds = [], weakRead: responseRead = false, weakSteps: responseSteps, listDelay = 0, promptFails = false, eventsFail = 0, rigEnv } = {}) => {
  if (responseRead) process.env.GATE_WEAK_READ = "1"; else delete process.env.GATE_WEAK_READ
  if (responseSteps !== undefined) process.env.GATE_WEAK_STEPS = String(responseSteps); else delete process.env.GATE_WEAK_STEPS
  Object.assign(process.env, { GATE_MODE: mode, GATE_DIR: dir })
  // Ester: by default a ready charter state with the first proposed names, signed by every model (the tests of the
  // marks and prompts were written with these names); `ester: null` = no charter, `ester: "<dir>"` = a real Ester folder
  delete process.env.ESTER_FIXTURE; delete process.env.ESTER_DIR
  if (ester === undefined) process.env.ESTER_FIXTURE = JSON.stringify(ESTER_FIXTURE)
  else if (typeof ester === "string") process.env.ESTER_DIR = ester
  else if (ester) process.env.ESTER_FIXTURE = JSON.stringify(ester)
  else process.env.ESTER_DIR = "/nonexistent-ester"
  if (rigEnv) Object.assign(process.env, { GATE_RIG: "1", ...rigEnv }); else for (const name of ["GATE_RIG", "GATE_TEST_WEAK", "GATE_FAKE_FILE"]) delete process.env[name]
  if (defaultAgent) process.env.GATE_DEFAULT_AGENT = defaultAgent; else delete process.env.GATE_DEFAULT_AGENT
  if (ctxCap !== undefined) process.env.GATE_CTX_CAP = String(ctxCap); else delete process.env.GATE_CTX_CAP
  if (models) process.env.GATE_MODELS = models.join(","); else delete process.env.GATE_MODELS
  globalThis.__harnessRoutePaused = (route, group) => pausedRoutes.includes(route) || pausedRoutes.includes(`quota:${group}`)
  const hooks = new Map(), commands = new Map()
  const state = new Map(Object.entries(sessions).map(([id, value]) => [id, { ...value }]))
  const agentsMade = new Map([["orchestrate", { id: "orchestrate", mode: "primary", system: "ORCHESTRATE PROMPT\n4. last rule\n", permissions: [{ action: "shell", resource: "*", effect: "deny" }], request: { settings: {} } }]])
  const transforms = []
  const editorOf = () => ({ get: id => agentsMade.get(id), update: (id, edit) => { const agent = agentsMade.get(id) ?? { id }; edit(agent); agentsMade.set(id, agent) } })
  const calls = { switchAgent: [], switchModel: [], generate: [], prompts: [], compact: [] }
  const listeners = new Set()
  const hook = async (name, fn) => hooks.set(name, fn)
  const catalogTransforms = []
  let api_shown
  // what the picker would list after the transforms: `provider/model` keys
  const shown = () => {
    const kept = new Set((catalog ?? []).map(model => `${model.providerID}/${model.id}`))
    const draft = { list: () => [...kept].map(key => ({ providerID: key.split("/")[0], id: key.slice(key.indexOf("/") + 1) })), update: (p, m, edit) => { const model = { enabled: true }; edit(model); if (model.enabled === false) kept.delete(`${p}/${m}`) } }
    for (const fn of catalogTransforms) fn(draft)
    return [...kept]
  }
  const ctx = {
    experimental: { generate: { text: async ({ model, prompt }, { signal } = {}) => {
      calls.generate.push({ model, prompt })
      return { text: await attention(prompt, signal) }
    } } },
    // credentials: `noCreds` providers have an integration with no stored connection; every other one is self-authenticating
    provider: { get: async ({ providerID }) => noCreds.includes(providerID) ? { id: providerID, integrationID: providerID, settings: {} } : { id: providerID } },
    integration: { list: async () => noCreds.map(id => ({ id, connections: [] })) },
    session: {
      hook,
      get: async ({ sessionID }) => { const s = state.get(sessionID); if (!s) throw new Error("no session"); return { ...s } },
      switchAgent: async ({ sessionID, agent }) => {
        if (switchAgentFails) throw new Error("switchAgent failed")
        calls.switchAgent.push({ sessionID, agent }); state.get(sessionID).agent = agent
      },
      switchModel: async ({ sessionID, model }) => { if (switchModelFails) throw new Error("switchModel failed"); calls.switchModel.push({ sessionID, model }); state.get(sessionID).model = model },
      // session items; the gate also reads them to tell a pick from the app's remembered model: `items[sessionID]` when
      // given, else the shared `history` + a model-switched item (= the model was switched inside the session)
      context: async ({ sessionID } = {}) => items[sessionID] ?? [...history, { type: "model-switched" }],
      compact: async input => { calls.compact.push(input); return {} },
      prompt: async input => { if (promptFails) throw new Error("prompt failed"); calls.prompts.push(input); return api.send(input.sessionID, input.text, { metadata: input.metadata }) },
    },
    tool: { hook },
    agent: { list: async () => (listDelay && await sleep(listDelay), { data: Object.entries(roles).map(([id, model]) => ({ id, mode: "subagent", ...(model ? { model } : {}), ...(permissions[id] ? { permissions: permissions[id] } : {}) })) }),
      transform: async fn => { transforms.push(fn); return fn({ get: id => agentsMade.get(id), update: (id, edit) => { const agent = agentsMade.get(id) ?? { id }; edit(agent); agentsMade.set(id, agent) } }) },
      get: async ({ agentID }) => ({ data: { id: agentID, ...(agentModel ? { model: agentModel } : {}) } }) },
    // model transform as the server runs it: over the model list of the rig; `reload` runs every transform again
    model: { transform: async fn => { catalogTransforms.push(fn) }, reload: async () => { calls.reload = (calls.reload ?? 0) + 1; shown() },
      ...(catalog ? { list: async () => ({ data: catalog.filter(model => shown().includes(`${model.providerID}/${model.id}`)) }) } : {}), default: async () => { if (!defaultModel) throw new Error("no default model"); return { location: {}, data: { ...defaultModel, modelID: defaultModel.id, name: "Fable" } } } },
    // catalog transform as the server runs it: over the model list of the rig; `reload` runs every transform again
    command: { transform: async fn => fn({ add: command => commands.set(command.name, command) }) },
    event: { subscribe: ({ signal } = {}) => (async function* () {
      if (eventsFail === true || eventsFail-- > 0) throw new Error("event stream lost") // true = always, N = the first N subscriptions
      const queue = []; let wake
      const push = event => { queue.push(event); wake?.() }
      listeners.add(push)
      signal?.addEventListener("abort", () => { listeners.delete(push); wake?.() }, { once: true })
      while (!signal?.aborted) {
        while (queue.length) yield queue.shift()
        await new Promise(resolve => { wake = resolve })
      }
    })() },
  }
  const stop = await plugin.setup(ctx)
  api_shown = shown
  const rows = file => existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : []
  const api = {
    hooks, commands, calls, dir, state, stop, roles, shown: () => api_shown(), history, agentsMade, retransform: async () => { for (const fn of transforms) await fn(editorOf()) },
    session: id => state.get(id),
    decisions: () => rows("decisions.jsonl").filter(row => row.at === "decision"),
    ledger: () => rows("decisions.jsonl"),
    misroutes: () => rows("misroutes.jsonl"),
    // admission of one human message; returns the (mutated) event
    send: async (sessionID, text, extra = {}) => {
      const event = { sessionID, messageID: extra.messageID ?? `msg_${++serial}`, prompt: { text, files: extra.files ?? [], agents: [], skills: [] },
        metadata: extra.metadata, delivery: extra.delivery ?? "queue" }
      await hooks.get("prompt")?.(event)
      return event
    },
    emit: async (type, sessionID, extra = {}) => {
      for (const push of listeners) push({ type, data: { sessionID, ...extra.data }, created: extra.created ?? Date.now() })
      await sleep(15)
    },
    // one model request of a session: the server tells every context hook which agent really runs it
    // one model request of a session, as the server runs it: resolve the model, then build the context
    resolve: async (sessionID, agent, extra = {}) => {
      const s = state.get(sessionID)
      const event = { sessionID, agent, kind: extra.kind ?? "primary", model: { ...(extra.model ?? s?.model ?? defaultModel) } }
      await hooks.get("experimental.model.resolve")?.(event)
      return event
    },
    context: async (sessionID, agent, extra = {}) => {
      const event = { sessionID, agent, messages: extra.messages ?? [], tools: extra.tools ?? {}, ...(extra.model ? { model: extra.model } : {}), system: extra.system ?? [{ type: "text", text: "HOME AGENT PROMPT" }] }
      await hooks.get("context")?.(event)
      return event
    },
    // one full idle turn: admission → started → terminal event
    turn: async (sessionID, text, extra = {}) => {
      const event = await api.send(sessionID, text, extra)
      await api.emit("session.execution.started", sessionID)
      const agent = state.get(sessionID).agent ?? defaultAgent ?? "auto"
      const request = await api.resolve(sessionID, agent)
      const context = await api.context(sessionID, agent, { tools: extra.tools ?? { read: {}, subagent: {} } })
      const during = { ...state.get(sessionID), requestModel: request.model, tools: Object.keys(context.tools), system: context.system.map(part => part.text).join("\n") }
      await api.emit(`session.execution.${extra.end ?? "succeeded"}`, sessionID)
      return { event, during, after: { ...state.get(sessionID) } }
    },
  }
  return api
}
