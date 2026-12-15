import { Plugin } from "@opencode/plugin"
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import * as core from "./gate-core.mjs"
import * as ester from "./ester-core.mjs"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"

// Gatekeeper (c25): decides the route of every human message in the `prompt` hook, before roles.ts (plugins load in
// file-name order: gate.ts < roles.ts, spike S3).
//   weak-direct  → role `response`: model of the Settings → Roles row `response` (old id `explore`, now stock), minimal direct prompt, no tools; light
//                  and medium questions that need nothing read or done
//   harness      → role `depth` (= strong): model of the row `depth` (old ids `orchestrator` / `orchestrator-model`), the orchestrator prompt and
//                  rights — very hard questions, anything to read or do, delegation to the builder slots (the gate
//                  itself never targets a builder); also the answer to every doubt, error and classifier timeout (2 s).
//                  The orchestrator decides itself whether it answers directly or delegates: no tag, one cache prefix.
// The session stays on agent `auto` in both. The weak model on the home model's provider = per-request override
// (nothing visible); on another provider = one session model switch with lazy restore (see gate-core `plan`).
// Mode = env GATE_MODE: off (inert) | shadow (default: classify without awaiting, log only, zero behaviour change) |
// enforce. Spike verdicts applied (scratchpad/reports/c25-g0-spikes.md): the route is set on EVERY admitted message
// (S8), a busy session is never switched down (S10), the label is `event.metadata.gate`, never a synthetic message,
// reasoning parts are stripped for the weak model (S5). A hand-picked agent or model switches the gate off for the session.
// Decision log + misroute log: <state>/opencode/gate/{decisions,misroutes}.jsonl (0600, never committed).

// the settings carry the names of the work; the earlier names are still read (new name first)
const ENV_NOW: Record<string, string> = { GATE_WEAK_READ: "GATE_RESPONSE_READ", GATE_WEAK_STEPS: "GATE_RESPONSE_STEPS", GATE_TEST_WEAK: "GATE_TEST_RESPONSE", GATE_MODELS: "GATE_ATTENTION_MODELS" }
// A desktop app is started with no environment of ours: the same settings may stand in `gate.json` beside the plugins
// folder (`{ "GATE_MODE": "enforce", … }`, strings). The environment wins; a missing or broken file = no settings.
const RIG_ONLY = new Set(["GATE_RIG", "GATE_TEST_WEAK", "GATE_TEST_RESPONSE", "GATE_FAKE_FILE"]) // never from a file: test hooks
export const fileSettings = (path: string): Record<string, string> => {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"))
    return Object.fromEntries(Object.entries(raw ?? {}).filter(([key, value]) => /^GATE_[A-Z_]+$/.test(key) && typeof value === "string" && !RIG_ONLY.has(key))) as Record<string, string>
  } catch { return {} }
}
const FILE_SETTINGS = fileSettings(join(dirname(fileURLToPath(import.meta.url)), "..", "gate.json"))
const env = (name: string) => (ENV_NOW[name] ? process.env[ENV_NOW[name]] ?? FILE_SETTINGS[ENV_NOW[name]] : undefined) ?? process.env[name] ?? FILE_SETTINGS[name]
const num = (name: string, fallback: number) => {
  const value = Number(env(name))
  return env(name) !== undefined && Number.isFinite(value) ? value : fallback
}
const modelRef = (key: string) => {
  const [path, variant] = key.split("#")
  const cut = path.indexOf("/")
  return { providerID: path.slice(0, cut), id: path.slice(cut + 1), ...(variant ? { variant } : {}) }
}
const modelKey = (model: any) => model?.providerID && model?.id ? `${model.providerID}/${model.id}` : null
const ROLE_ITEM_MARK = '<context key="role">', ROLE_ITEM = /<context key="role">[\s\S]*?<\/context>/g // the role block of roles.ts (ROLE_BLOCK)
const TERMINAL = /^session\.execution\.(?:succeeded|failed|interrupted|cancelled|canceled)$/

export const settings = () => ({
  mode: core.modeOf(env("GATE_MODE")),
  dir: env("GATE_DIR") || join(env("XDG_STATE_HOME") || join(homedir(), ".local", "state"), "opencode", "gate"),
  // explicit classifier chain; unset → the `gatekeeper` Roles row first, then DEFAULTS.models
  models: env("GATE_MODELS") === undefined ? undefined : env("GATE_MODELS")!.split(",").map(item => item.trim()).filter(Boolean),
  // test hooks, live only on a rig (GATE_RIG=1): GATE_TEST_WEAK = marker that forces a message weak, GATE_FAKE_FILE = fake classifier
  testWeak: env("GATE_RIG") === "1" ? env("GATE_TEST_WEAK") || undefined : undefined,
  // weak turn reads project files: read-only tools, the read boundary in classifier + heuristics (0 / unset = no tools)
  weakRead: env("GATE_WEAK_READ") === "1",
  weakSteps: num("GATE_WEAK_STEPS", core.DEFAULTS.weakSteps),
  logText: env("GATE_LOG_TEXT") !== "0",
  homeAgent: core.DEFAULTS.homeAgent,
  // agent of a session nobody picked an agent for (config `default_agent`); unset → learned from the first request
  defaultAgent: env("GATE_DEFAULT_AGENT") || undefined,
  ctxCap: num("GATE_CTX_CAP", core.DEFAULTS.ctxCap), // strong context cap in tokens (step compaction); 0 = off
  fakeFile: env("GATE_RIG") === "1" ? env("GATE_FAKE_FILE") : undefined, // rig only: file content `hang` | `error` | `garbage` | a verdict line
})

export default Plugin.define({
  id: "gate",
  async setup(ctx: any) {
    // `auto` has no file of its own: it is the manual `orchestrate` agent (ONE prompt source: agents/orchestrate.md,
    // same rights) under another id + rule 5 (authorship mark). Created here, so without this plugin there is no `auto`
    // at all. Plugin transforms run BEFORE the agent files are loaded (2.5.1: the editor lists built-ins only), so the
    // file is read here; the model of `auto` stays what config `agents.auto.model` says.
    let autoError: string | undefined // no `auto` agent was made: logged below, once the ledger exists
    try {
      const file = new URL(`../agents/${core.DEFAULTS.manualAgent}.md`, import.meta.url)
      const made = existsSync(file) ? core.agentFile(readFileSync(file, "utf8")) : null
      await ctx.agent?.transform?.((editor: any) => {
        const base = editor.get(core.DEFAULTS.manualAgent)
        const system = base?.system ?? made?.system
        if (!system) return
        editor.update(core.DEFAULTS.homeAgent, (agent: any) => {
          agent.mode = "primary"
          agent.hidden = false
          agent.description = core.AUTO_AGENT_DESCRIPTION
          agent.color = "#8b5cf6"
          agent.system = `${String(system).replace(/\s+$/, "")}\n${env("GATE_WEAK_READ") === "1" ? core.AUTO_AGENT_RULE_READ : core.AUTO_AGENT_RULE}\n`
          agent.permissions = base?.permissions ?? [...(agent.permissions ?? []), ...made!.permissions]
          if (base?.request) agent.request = base.request
        })
      })
    } catch (error) { autoError = String(error).slice(0, 200) }
    const cfg = settings()
    if (cfg.mode === "off") return
    const homeAgent = cfg.homeAgent
    let journalWriteErrors = 0 // journal-v2: failed appends since the last successful row (surfaced on that row, never silently swallowed)
    const append = (file: string, row: Record<string, unknown>) => {
      try {
        if (!existsSync(cfg.dir)) mkdirSync(cfg.dir, { recursive: true, mode: 0o700 })
        const path = join(cfg.dir, file)
        const fresh = !existsSync(path)
        const surfaced = journalWriteErrors > 0 ? { journalWriteErrors } : {}
        appendFileSync(path, JSON.stringify({ ts: Date.now(), ...row, ...surfaced }) + "\n", { mode: 0o600 })
        journalWriteErrors = 0
        if (fresh) chmodSync(path, 0o600)
      } catch { journalWriteErrors++ }
    }
    const ledger = (row: Record<string, unknown>) => append("decisions.jsonl", row)
    const misroute = (row: Record<string, unknown>) => append("misroutes.jsonl", row)
    if (autoError) ledger({ at: "auto-agent.error", error: autoError })

    // ---- classifier: sessionless generate.text, primary → fallback on error/pause/timeout/unparseable (GATE_MODELS overrides), LRU ----
    // roles.ts publishes its pause table: a classifier route whose quota is on pause (openai/* shares quota:chatgpt with
    // the alpha model) is skipped at once, the next model of the chain is asked instead.
    const attentionPaused = (model: string) => {
      const route = model.split("#")[0]
      return Boolean((globalThis as any).__harnessRoutePaused?.(route, route.startsWith("openai/") ? "chatgpt" : route.startsWith("commandcode/") && !route.includes("free") ? "commandcode" : undefined))
    }
    const generate = ctx.experimental?.generate?.text ? ctx.experimental.generate : ctx.generate
    const complete = async ({ model, prompt, signal }: { model: string; prompt: string; signal: AbortSignal }) => {
      if (cfg.fakeFile) {
        let fake = ""
        try { fake = readFileSync(cfg.fakeFile, "utf8").trim() } catch {}
        if (fake === "hang") return await new Promise<string>((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }))
        if (fake === "error") throw new Error("fake classifier error")
        if (fake === "garbage") return "I think this is light."
        if (fake) return fake
      }
      if (!generate?.text) throw new Error("generate.text unavailable")
      const out = await generate.text({ model: modelRef(model), prompt }, { signal })
      return String(out?.text ?? "")
    }
    // Settings → Roles rows: `depth` = orchestrator model behind `auto`, `attention` = classifier model,
    // `response` = weak model (old ids = fallback). Read
    // from the agent list (same call roles.ts uses for the builder slots), refreshed every 3 s → a change on the Roles
    // page applies to the next message, no restart. No row / no model in it → agent model / DEFAULTS.
    let roles: { home?: string; classifier?: string; weak?: string } = {}, rolesAt = 0
    let rolesLoad: Promise<typeof roles> | undefined
    const rowKey = (model: any) => typeof model === "string" ? model : model?.providerID && model?.id ? `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}` : undefined
    const roleRows = async () => {
      if (Date.now() - rolesAt < 3000) return roles
      // one fetch at a time, shared by concurrent callers: a caller that arrived during the first fetch used to get the
      // empty start value (no rows → home = the agent's own model, e.g. the picker entry no request can go to)
      return rolesLoad ??= (async () => {
        try {
          const listed = await ctx.agent?.list?.()
          const agents: any[] = Array.isArray(listed) ? listed : listed?.data ?? []
          const of = (id: string) => rowKey(agents.find(agent => agent?.id === id)?.model)
          // Roles rows (new Ester names, old ids as fallback so picked models carry over):
          // home = `depth` (was `orchestrator`; GATE_HOME_ROW may still name `orchestrator-model`),
          // classifier = `attention` (was `gatekeeper`), weak = `response` (was `explore`, now stock).
          const homeId = env("GATE_HOME_ROW") || core.DEFAULTS.roleHome
          const next = { home: of(homeId) ?? of(core.DEFAULTS.roleHome) ?? of("orchestrator") ?? of("orchestrator-model"), classifier: of(core.DEFAULTS.roleClassifier) ?? of("gatekeeper"), weak: of(core.DEFAULTS.roleWeak) ?? of("explore") }
          // rank 190: an empty read (cold start, rows not loaded yet) is never cached — the next message reads
          // again (one shared local agent-list call); a failed read keeps the last good rows and retries next time
          roles = next
          rolesAt = Object.values(next).some(Boolean) ? Date.now() : 0
        } catch { rolesAt = 0 }
        rolesLoad = undefined
        return roles
      })()
    }
    // credentials of a provider: no integration behind it (self-authenticating, e.g. claude-agent), a key in its settings,
    // or a stored connection. Unknown (API missing / error) → true: never take a pick away on a guess.
    const hasCreds = async (providerID: string) => {
      try {
        const got = await ctx.provider?.get?.({ providerID })
        const info = got?.data ?? got
        if (!info) return true
        if (!info.integrationID || info.settings?.apiKey) return true
        const listed = await ctx.integration?.list?.()
        const all: any[] = Array.isArray(listed) ? listed : listed?.data ?? []
        const row = all.find(item => item?.id === info.integrationID)
        return row ? (row.connections ?? []).length > 0 : true
      } catch { return true }
    }
    // why a session of `auto` sits on a model that is not its own (ledger `rehome.cause`)
    const pickCause = async (sessionID: string, model: string): Promise<string> => {
      const providerID = model.slice(0, model.indexOf("/"))
      if (!(await hasCreds(providerID))) return `no-credentials: ${providerID}`
      try {
        const items: any[] = (await ctx.session.context?.({ sessionID })) ?? []
        const kind = (item: any) => item?.type ?? item?.role
        const replied = items.some(item => kind(item) === "assistant" && (item.content ?? []).some((part: any) => part?.type === "text" && String(part.text ?? "").trim()))
        const switched = items.some(item => kind(item) === "model-switched")
        return !replied && !switched ? "initial-model" : "picked"
      } catch { return "picked" }
    }
    // catalog: display name (authorship mark) and context window (weak-window guard) per model, refreshed every 60 s
    let catalog = new Map<string, { name?: string; window?: number }>(), catalogAt = 0
    let catalogLoad: Promise<typeof catalog> | undefined
    const models = async () => {
      if (Date.now() - catalogAt < 60000) return catalog
      // one fetch at a time, shared by concurrent callers; an empty or failed answer is not kept (seen live: right after
      // a server start the list is still empty → the label said `Orchestrator · fable` for a minute, the reply `… · Fable 5.2`)
      return catalogLoad ??= (async () => {
        try {
          const listed = await ctx.model?.list?.()
          const data: any[] = Array.isArray(listed) ? listed : listed?.data ?? []
          if (data.length) { catalog = new Map(data.map(model => [`${model.providerID}/${model.id}`, { name: model.name, window: model.limit?.input ?? model.limit?.context }])); catalogAt = Date.now() }
        } catch {}
        catalogLoad = undefined
        return catalog
      })()
    }
    // Ester: the charter state, read from the files its procedure writes (never written here). Re-read every 3 s; a
    // charter that fails `verify` (a manual edit) counts as empty and leaves one ledger row per distinct failure.
    const esterDir = env("ESTER_DIR") || join(dirname(fileURLToPath(import.meta.url)), "..", "ester")
    let esterAt = 0, esterNow: any = ester.EMPTY
    const esterSeen = new Set<string>()
    const esterState = () => {
      if (Date.now() - esterAt < 3000) return esterNow
      esterAt = Date.now()
      // test hook, live only under `node --test`: a ready state instead of the files
      if (env("NODE_TEST_CONTEXT") && env("ESTER_FIXTURE")) { try { esterNow = JSON.parse(env("ESTER_FIXTURE")!) } catch { esterNow = ester.EMPTY } }
      else { try { esterNow = existsSync(esterDir) ? ester.loadState(esterDir) : ester.EMPTY } catch (error) { esterNow = { ...ester.EMPTY, ok: false, errors: [String((error as any)?.message ?? error)] } } }
      core.knowParts(esterNow.everParts)
      core.knowParts([esterNow.names?.response, esterNow.names?.deep])
      if (!esterNow.ok) { const key = JSON.stringify(esterNow.errors ?? []); if (!esterSeen.has(key)) { esterSeen.add(key); ledger({ at: "ester-tamper", errors: (esterNow.errors ?? []).slice(0, 5) }) } }
      return esterNow
    }
    // the part name of a role for the model that answers: with a named charter, signed or not (the mark keeps it);
    // a signed model takes part in the arrangement by its own choice: only its mark carries the arrangement's
    // name, and only it gets the self-description block (`signedPart`).
    const partOf = (role: string, key: string | null | undefined, name?: string) => {
      const E = esterState()
      // the display name is compared only when it is a real one: while the catalog is not loaded yet the "name" is the
      // tail of the route id, and comparing that made a signed model look unsigned (seen on a fresh start: label
      // `fable`, reply signed with the plain model name for the first minute)
      const path = String(key ?? "").split("#")[0], real = name && name !== path.slice(path.lastIndexOf("/") + 1) ? name : undefined
      const signed = E.signed === "*" || ester.isSigned(E, String(key ?? ""), real)
      const part = core.esterPart(E, role)
      const signedPart = core.esterSignedPart(E, role, signed)
      return { part, signedPart, arrangement: signedPart ? E.names.name : null }
    }
    const nameOf = async (key: string | null | undefined) => {
      const path = (key ?? "").split("#")[0]
      return (await models()).get(path)?.name || path.slice(path.lastIndexOf("/") + 1) || "?"
    }
    const size = new Map<string, number>()  // session → tokens of its last answered request
    const compacting = new Set<string>()    // sessions with a compaction requested and not seen done yet
    const attentionChain = () => cfg.models ?? (roles.classifier ? [roles.classifier, ...core.DEFAULTS.models.filter(model => model !== roles.classifier)] : [...core.DEFAULTS.models])
    const classify = core.makeAttention({ complete, models: attentionChain, paused: attentionPaused })

    // ---- state ----
    type Decision = { id: string; route: string; text: string; ts: number; applied: boolean; dir?: string; escalated?: boolean; layer?: string }
    const last = new Map<string, Decision>()          // per session: previous decision (prev route, /strong text, misroute target)
    const byMessage = new Map<string, any>()          // hook is not exactly-once: one decision per messageID
    const busy = new Map<string, boolean>()           // own map from session.execution.* (no session.status on 2.5.1, S10)
    const response = new Map<string, { id: string; at: number; role: "response"; pick: string; how: string; model?: string | null; mark?: string; part?: string | null; steps?: number }>() // session → its running weak turn (model = what answers; null = override refused → plain orchestrator turn)
    const overrides = new Map<string, number>()       // /strong: one-turn override
    const locks = new Map<string, Promise<unknown>>() // prompt hooks of one session never interleave
    const locked = <T>(sessionID: string, fn: () => Promise<T>): Promise<T> => {
      const run = (locks.get(sessionID) ?? Promise.resolve()).then(fn, fn)
      const tail = run.catch(() => undefined)
      locks.set(sessionID, tail)
      void tail.then(() => { if (locks.get(sessionID) === tail) locks.delete(sessionID) })
      return run
    }
    const cap = (map: Map<string, unknown>, max = 512) => { while (map.size > max) map.delete(map.keys().next().value!) }

    // A session created without an agent has `agent` and `model` EMPTY and runs the config defaults (desktop app, TUI,
    // `opencode run` without flags — most human sessions). The plugin API has no "read default agent": the default is
    // GATE_DEFAULT_AGENT, else the agent the server actually ran such a session on (seen in the context hook, kept in
    // default-agent.json). Unknown yet → the message passes untouched (`default-agent-unknown`).
    const defaultPath = join(cfg.dir, "default-agent.json")
    let learned: string | undefined
    try { const saved = JSON.parse(readFileSync(defaultPath, "utf8"))?.agent; if (typeof saved === "string" && saved) learned = saved } catch {}
    const agentless = new Set<string>() // root sessions seen with no agent of their own
    const defaultAgent = () => cfg.defaultAgent ?? learned
    const learn = (sessionID: string, agent: unknown) => {
      if (cfg.defaultAgent) return
      if (typeof agent !== "string" || !agent || agent === learned || !agentless.has(sessionID)) return
      learned = agent
      try {
        if (!existsSync(cfg.dir)) mkdirSync(cfg.dir, { recursive: true, mode: 0o700 })
        writeFileSync(defaultPath, JSON.stringify({ agent }), { mode: 0o600 })
      } catch {}
      ledger({ at: "default-agent", agent, sessionID })
    }
    const seen = (sessionID: string, session: any) => {
      if (session && !session.agent && !session.parentID) { agentless.add(sessionID); while (agentless.size > 512) agentless.delete(agentless.values().next().value!) }
      else agentless.delete(sessionID)
      return session?.agent ?? defaultAgent()
    }
    // Any other agent (orchestrator / build / plan / a subagent session) = gate fully off: no classifier call, no change,
    // NO ledger row. The one logged pass = an agent-less session whose default agent is not known yet.
    const passed = (id: string, session: any, agent: string | undefined) => {
      if (!session?.parentID && !session?.agent && !agent) ledger({ at: "pass", id, mode: cfg.mode, sessionID: session?.id, reason: "default-agent-unknown", agent: null })
    }
    // Base model = what the server runs `auto` on when the session has no model of its own: the agent's `model`, else the
    // server default. Home model = the `orchestrator` Roles row, else the base. A session model that is neither
    // home nor a model the gate itself put there is the human's own pick → gate off (PASS).
    let base: Promise<string | null> | undefined
    const baseKey = () => base ??= (async () => {
      try {
        const out = await ctx.agent?.get?.({ agentID: homeAgent })
        const agent = out?.data ?? out
        const model = typeof agent?.model === "string" ? modelRef(agent.model) : agent?.model ?? agent?.request?.model
        const id = model?.id ?? model?.modelID ?? model?.model
        if (model?.providerID && id) return `${model.providerID}/${id}`
      } catch {}
      try {
        const out = await ctx.model?.default?.()
        const model = out?.data ?? out
        if (model?.providerID && (model.id ?? model.modelID)) return `${model.providerID}/${model.id ?? model.modelID}`
      } catch {}
      base = undefined // unknown now: ask again next time
      return null
    })()
    const homeFull = async () => (await roleRows()).home ?? await baseKey() // may carry `#variant`
    const homeKey = async () => (await homeFull())?.split("#")[0] ?? null
    const homeRef = async () => { const key = await homeFull(); return key ? modelRef(key) : undefined }
    const provider = (key: string | null | undefined) => key ? key.slice(0, key.indexOf("/")) : undefined
    // The picker entry "Auto" follows the `orchestrator` row: when the model of the `auto` agent is a virtual `<p>/auto`
    // and the catalog has the same entry on the row's provider, THAT one is the pin (config: an `auto` model under every
    // usable provider). The row moves to another provider → the session is switched once to that provider's `auto`
    // (the picker keeps saying "Auto"), never to the concrete model.
    const isAuto = (key: string | null | undefined) => Boolean(key && key.endsWith("/auto"))
    const pinKey = async () => {
      const base = await baseKey(), home = await homeKey()
      if (!isAuto(base) || !home || provider(home) === provider(base)) return base
      const there = `${provider(home)}/auto`
      return (await models()).has(there) ? there : base
    }
    // The picker shows "Auto" in ONE group: the provider of the `orchestrator` row. The config lists the entry under
    // every usable provider (a config PATCH cannot add or drop a model at runtime — tried live, ignored; `editor.remove`
    // is undone by the config, which is applied after the transforms); this model transform switches it off
    // (`enabled = false`: gone from the model list and the picker) everywhere else, and `model.reload()` re-runs it when the row moves to another provider
    // (checked every 3 s and on every message; no restart). Unknown row / no entry on the row's provider → nothing is
    // removed. Never asked before the Roles rows are readable: an early `baseKey()` would cache a start-up default.
    // The chosen entry is also forced `status = "active"`: a provider plugin can list its `auto` model as hidden
    // (claude-agent does: `hidden: true` in its model list), which the catalog turns into `status: "deprecated"`;
    // the UI then cannot resolve the session's model and labels it `auto (unavailable)` even though it is enabled.
    let autoAt: string | undefined
    try {
      await ctx.model?.transform?.((editor: any) => {
        const autos: string[] = (editor.list?.() ?? []).filter((model: any) => model?.id === "auto").map((model: any) => model.providerID)
        if (!autoAt || !autos.includes(autoAt)) return
        for (const id of autos) if (id !== autoAt) editor.update(id, "auto", (model: any) => { model.enabled = false })
        editor.update(autoAt, "auto", (model: any) => { model.status = "active" })
      })
    } catch {}
    const placeAuto = async () => {
      try {
        if (!ctx.model?.reload || !(await roleRows()).home || !isAuto(await baseKey())) return
        const want = provider(await homeKey())
        if (!want || want === autoAt) return
        autoAt = want
        await ctx.model.reload()
        catalogAt = 0
        // no ledger row: placement housekeeping flooded decisions.jsonl with auto-entry rows
        // (250 of 335 rows on 2026-12-13, all provider=claude-agent); errors below still log.
      } catch (error) { ledger({ at: "auto-entry.error", error: String(error).slice(0, 200) }) }
    }
    const autoTimer = setInterval(() => { void placeAuto() }, 3000)
    ;(autoTimer as any).unref?.()
    const isPin = async (key: string | null | undefined) => { const base = await baseKey(); return Boolean(key && (key === base || (isAuto(base) && isAuto(key)))) }
    const paused = (route: string) => Boolean((globalThis as any).__harnessRoutePaused?.(route))
    // Gate target (human decision 2026-12-14, no factory fallback): the `response` row model when
    // unpaused; else the explicit GATE_WEAK_MODELS env list, first unpaused; else none → the strong
    // route (Depth). Builder slots are never a gate target.
    const targetFor = async (route: string): Promise<string | undefined> => {
      if (route !== core.RESPONSE) return undefined
      const rowModel = (await roleRows()).weak
      if (rowModel && !paused(rowModel.split("#")[0])) return rowModel
      const envList = [...(env("GATE_WEAK_MODELS") ?? "").split(",").map(item => item.trim()).filter(Boolean), ...(core.DEFAULTS.weakModels ?? [])]
      return envList.find(key => key && !paused(key.split("#")[0]))
    }
    const turnOf = (sessionID: string) => { const turn = response.get(sessionID); return turn && turn.model !== null ? turn : undefined }
    // owned = sessions whose model the gate itself set. { weak, back }: moved to a weak model of another provider (lazy
    // restore; back = the session's own model before, null = it had none → home). { home }: put on the home model because
    // the home row is on another provider than the base (no per-request override across providers). Persisted: a restart
    // must not read either as a manual pick.
    const ownedPath = join(cfg.dir, "owned.json")
    const owned = new Map<string, { weak?: string; back?: any; home?: string }>()
    try { for (const [id, value] of Object.entries(JSON.parse(readFileSync(ownedPath, "utf8")))) owned.set(id, value as any) } catch {}
    // Read-modify-write of ONE key: the server runs a copy of this plugin per project folder it has open, all over the
    // same file — writing the whole in-memory map dropped the entries of the other copies' sessions.
    const saveOwned = (sessionID: string) => {
      cap(owned, 200)
      try {
        let disk: Record<string, unknown> = {}
        try { disk = JSON.parse(readFileSync(ownedPath, "utf8")) ?? {} } catch {}
        delete disk[sessionID]
        const value = owned.get(sessionID)
        if (value) disk[sessionID] = value
        const keys = Object.keys(disk)
        for (const key of keys.slice(0, Math.max(0, keys.length - 200))) delete disk[key]
        if (!existsSync(cfg.dir)) mkdirSync(cfg.dir, { recursive: true, mode: 0o700 })
        writeFileSync(ownedPath, JSON.stringify(disk), { mode: 0o600 })
      } catch {}
    }
    // roles.ts asks this for the role of the running turn of an `auto` session: "weak" = no tools, no role block;
    // undefined = orchestrator.
    // One global, many copies of this plugin (one per project folder the server has open): each copy registers its own
    // lookup and the global asks them all. A plain assignment made the LAST copy the only one roles.ts could see — a
    // weak turn of any other folder lost its read-only permission rule (seen live: a pending permission prompt, no reply).
    const roleLookups: Set<(sessionID: string) => string | undefined> = (globalThis as any).__gateRoleLookups ??= new Set()
    const roleLookup = (sessionID: string) => { const role = turnOf(sessionID)?.role; return role === "response" ? "weak" : role } // "weak" is the word roles.ts asks for (interface between the two plugins)
    roleLookups.add(roleLookup)
    ;(globalThis as any).__gateRole = (sessionID: string) => { for (const lookup of roleLookups) { const role = lookup(sessionID); if (role) return role } return undefined }
    // roles.ts: id of the running gate-response turn of a session (read-call cap resets when the turn id changes)
    const turnLookups: Set<(sessionID: string) => string | undefined> = (globalThis as any).__gateResponseTurnLookups ??= new Set()
    turnLookups.add((sessionID: string) => turnOf(sessionID)?.id)
    ;(globalThis as any).__gateResponseTurn = (sessionID: string) => { for (const lookup of turnLookups) { const id = lookup(sessionID); if (id) return id } return undefined }
    // roles.ts: Response web lookup (TinyFish via ctx_execute) — ledger row marks the turn for the [[deeper]]-rate and Response-token measures
    const webLookups: Set<(sessionID: string, info: { searches?: number; fetches?: number }) => void> = (globalThis as any).__gateResponseWebLookups ??= new Set()
    webLookups.add((sessionID: string, info: { searches?: number; fetches?: number }) => {
      const turn = turnOf(sessionID)
      if (!turn) return
      ledger({ at: "response-web", id: turn.id, sessionID, ...info })
    })
    ;(globalThis as any).__gateResponseWeb = (sessionID: string, info: { searches?: number; fetches?: number }) => { for (const fn of webLookups) try { fn(sessionID, info) } catch {} }
    // roles.ts: the tools a weak turn keeps (and the only actions it is allowed); undefined = none
    ;(globalThis as any).__gateWeakTools = cfg.weakRead ? new Set<string>(core.RESPONSE_TOOLS) : undefined
    const capped = new Set<string>() // decisions whose weak turn ran into the step cap
    // decisions whose weak turn was refused a look into `loop/**` by roles.ts (the loop is the orchestrator's): the turn
    // is handed over when it ends, whatever the weak model wrote. One global, every copy of the plugin answers for its own turns.
    const loopDenied = new Set<string>()
    const denials: Set<(sessionID: string, action: string) => void> = (globalThis as any).__gateWeakDenials ??= new Set()
    const onDenied = (sessionID: string, action: string) => {
      const turn = response.get(sessionID)
      if (!turn || loopDenied.has(turn.id)) return
      loopDenied.add(turn.id); cap(loopDenied as any)
      ledger({ at: "weak-loop", id: turn.id, sessionID, action })
    }
    denials.add(onDenied)
    ;(globalThis as any).__gateWeakLoopDenied = (sessionID: string, action: string) => { for (const fn of denials) try { fn(sessionID, action) } catch {} }
    // Where the loop of a project stands, from its files (what loop.py `status` reads): no cycle file → no loop;
    // loop/STOP → paused; else the first open stage of the earliest unfinished cycle. Read at admission and for every
    // strong request; the result goes into the mark line (gate-core `loopSuffix`).
    const loopState = (directory: unknown) => {
      try {
        const root = typeof directory === "string" && directory ? directory : ctx.location?.directory
        const cycles = root && join(root, "loop", "cycles")
        if (!cycles || !existsSync(cycles)) return null
        const names = readdirSync(cycles).filter(name => /^\d+\.md$/.test(name)).sort((a, b) => parseInt(a) - parseInt(b))
        if (!names.length) return null
        if (existsSync(join(root, "loop", "STOP"))) return { paused: true }
        const stage = core.loopStage(names.map(name => ({ n: parseInt(name), text: readFileSync(join(cycles, name), "utf8") })))
        return stage ? { stage } : {}
      } catch { return null }
    }
    // The loop part of the mark is SESSION-scoped: only the session that directs the loop of its project shows it
    // (human decision after the trial: a greeting in a fresh dialogue said `In Loop · Paused` because of an old
    // loop/STOP). A session becomes the director with `/loop <text>`, `/loop resume` or a `loop` tool call that starts
    // or advances the loop (init | setup | new | go — roles.ts reports it through `__gateLoopDirected`); the last one
    // to do so directs. `/loop clear` in the directing session ends it. Every other session of the project, and the
    // director before its first start / after clear: the plain mark. Kept in a file (project folder → session id),
    // read each time: it survives a restart and is the same for every copy of the plugin.
    const directorPath = join(cfg.dir, "loop-director.json")
    const loopRoot = (directory: unknown) => {
      const root = typeof directory === "string" && directory ? directory : ctx.location?.directory
      if (!root) return undefined
      try { return realpathSync(root) } catch { return root }
    }
    const directors = (): Record<string, string> => { try { return JSON.parse(readFileSync(directorPath, "utf8")) ?? {} } catch { return {} } }
    const directorOf = (directory: unknown) => { const root = loopRoot(directory); return root ? directors()[root] : undefined }
    const direct = (sessionID: string, directory: unknown, on: boolean, why: string) => {
      try {
        const root = loopRoot(directory)
        if (!root || !sessionID) return
        const disk = directors(), before = disk[root]
        if (on ? before === sessionID : before !== sessionID) return // clear from a session that does not direct changes nothing
        if (on) disk[root] = sessionID; else delete disk[root]
        const keys = Object.keys(disk)
        for (const key of keys.slice(0, Math.max(0, keys.length - 200))) delete disk[key]
        if (!existsSync(cfg.dir)) mkdirSync(cfg.dir, { recursive: true, mode: 0o700 })
        writeFileSync(directorPath, JSON.stringify(disk), { mode: 0o600 })
        ledger({ at: "loop-director", sessionID, dir: root, on, why, ...(before ? { before } : {}) })
      } catch {}
    }
    ;(globalThis as any).__gateLoopDirected = (sessionID: string, cmd: string, directory: unknown) => { if (core.LOOP_DIRECTS.includes(cmd)) direct(sessionID, directory, true, `tool:${cmd}`) }
    const loopSuffixOf = (sessionID: string, directory: unknown) => directorOf(directory) === sessionID ? core.loopSuffix(loopState(directory)) : ""
    // loop_active = the project of the session has `loop/` and no `loop/STOP`: one bit for the classifier, never a rule
    const loopActive = (directory: unknown) => {
      try { const root = typeof directory === "string" && directory ? directory : ctx.location?.directory; return Boolean(root) && existsSync(join(root, "loop")) && !existsSync(join(root, "loop", "STOP")) } catch { return false }
    }

    // ---- one decision ----
    const judge = async (input: { sessionID: string; messageID?: string; text: string; files: unknown[]; agents: unknown[]; skills: unknown[];
      override: boolean; busy: boolean; loopActive?: boolean }) => {
      const prev = last.get(input.sessionID)
      const f = core.features(input.text, { files: input.files, agents: input.agents, skills: input.skills, prev, messageID: input.messageID })
      const h = core.heuristic(f, { weakRead: cfg.weakRead })
      const hard = core.hardRule(f, { override: input.override, busy: input.busy })
      let verdict = null, fail: string | undefined, call: any = null
      // Softroute (2026-12-13): a busy session is still classified — the verdict lands in the ledger instead of the
      // old blind spot. Nov-direct (2026-12-13): `decide` no longer ends busy deep by itself — busy with a verdict
      // follows the verdict, busy without one defaults direct (layer `nov-default-direct`); `plan` still never
      // moves a running session down (S10), so a busy direct decision is applied deep while the session runs.
      if ((!hard || hard === "busy") && !f.trivial) {
        await roleRows()
        const glance = partOf("attention", roles.classifier ?? core.DEFAULTS.models?.[0]).signedPart ? `${core.esterGlance(esterState())}\n` : ""
        call = await classify(glance + core.attentionPrompt(input.text, { prevRoute: prev?.route, attach: f.attach, weakRead: cfg.weakRead, loopActive: input.loopActive, prevEscalated: Boolean(prev?.escalated) }))
        verdict = call.verdict
        fail = call.fail
      }
      let decision = core.decide({ f, h, verdict, fail, hard, cfg: { ...cfg, loopActive: input.loopActive } })
      // test hook (GATE_RIG=1 + GATE_TEST_WEAK=<marker>; off in live use): a message carrying the marker is sent weak whatever the
      // classifier said — the only way to exercise the escalation hop on purpose
      if (cfg.testWeak && !input.override && input.text.includes(cfg.testWeak)) decision = { ...decision, route: core.RESPONSE, source: "test", conf: 1, reasons: ["test-weak"], layer: "test" }
      return { f, h, hard: hard ?? null, verdict, call, prev, ...decision }
    }
    // journal-v2 shadow verdict: hard-rule decisions that never ran the classifier (confirm/negative/too-long;
    // busy is classified since softroute, so a busy verdict already lands in its decision row) held no verdict
    // to audit. Fire-and-forget AFTER the decision row: classify async, log only, the route is already fixed.
    // Synthetic deliveries stay out (watchdog/background/override keep zero classifier calls).
    const SHADOW_HARD = new Set(["busy", "confirm-followup", "negative-followup", "too-long"])
    const shadowVerdict = (id: string, sessionID: string, text: string, judged: any, busyNow: boolean, loopActiveFlag?: boolean) => (async () => {
      try {
        await roleRows()
        const glance = partOf("attention", roles.classifier ?? core.DEFAULTS.models?.[0]).signedPart ? `${core.esterGlance(esterState())}\n` : ""
        const call = await classify(glance + core.attentionPrompt(text, { prevRoute: judged.prev?.route, attach: judged.f.attach, weakRead: cfg.weakRead, loopActive: loopActiveFlag, prevEscalated: Boolean(judged.prev?.escalated) }))
        const cf = core.decide({ f: judged.f, h: judged.h, verdict: call.verdict, fail: call.fail, hard: null, cfg: { ...cfg, loopActive: loopActiveFlag } })
        ledger({ at: "shadow-verdict", id, sessionID, hard: judged.hard, busy: busyNow, verdict: call.verdict, shadowVerdict: call.verdict, fail: call.fail ?? null, model: call.model ?? null, ms: call.ms, cached: call.cached ?? false, shadowRoute: cf.route, shadowSource: cf.source, shadowConf: cf.conf })
      } catch (error) { ledger({ at: "shadow-verdict", id, sessionID, hard: judged.hard, busy: busyNow, verdict: null, shadowVerdict: null, fail: "error", error: String(error).slice(0, 200) }) }
    })()
    const row = (id: string, event: any, text: string, session: any, mode: string, judged: any, extra: Record<string, unknown>) => ({
      at: "decision", id, mode, sessionID: event.sessionID, messageID: event.messageID ?? null, delivery: event.delivery ?? null,
      text: cfg.logText ? text.slice(0, 4000) : undefined, chars: text.length,
      agent: session?.agent ?? null, model: modelKey(session?.model), features: judged.f, heuristic: judged.h, verdict: judged.verdict,
      classifier: judged.call ? { model: judged.call.model ?? null, ms: judged.call.ms, cached: judged.call.cached, calls: judged.call.calls, skipped: judged.call.skipped ?? [], fail: judged.call.fail ?? null } : null,
      route: judged.route, source: judged.source, conf: judged.conf, confSrc: judged.verdict ? "classifier" : judged.source, reasons: judged.reasons, prevRoute: judged.prev?.route ?? null, prevHop: judged.prev?.escalated ? 1 : 0, layer: judged.layer ?? null,
      // nov-direct hop flag: 1 = this no-verdict direct decision may be followed by a [[deeper]] hop; join `escalate` rows by id (withdrawal measure: trailing 7d, min 20 applied, >30% hops or >10% complaints — NOV_WITHDRAW in gate-core.mjs, loop/PLAN.md)
      hop: judged.layer === "nov-default-direct" ? 1 : 0, ...extra,
    })
    const remember = (sessionID: string, decision: Decision, judged: any) => {
      // a complaint right after a weak turn = implicit bad verdict on that turn
      if (judged.f.negFollow && judged.prev) misroute({ signal: "negative-followup", sessionID, decision: judged.prev.id, route: judged.prev.route, corrected: core.HARNESS,
        text: cfg.logText ? judged.prev.text.slice(0, 4000) : undefined })
      last.set(sessionID, decision); cap(last)
    }

    await ctx.session.hook("prompt", async (event: any) => {
      try {
        const text: string = typeof event.prompt?.text === "string" ? event.prompt.text : ""
        const files = event.prompt?.files ?? [], agents = event.prompt?.agents ?? [], skills = event.prompt?.skills ?? []
        const sessionID: string = event.sessionID
        const started = Date.now()
        const id = `g${started.toString(36)}${Math.random().toString(36).slice(2, 6)}`
        const pending = overrides.delete(sessionID) // consumed once, also when the metadata mark made the round trip
        const override = event.metadata?.gateOverride === "strong" || pending
        const busyNow = busy.get(sessionID) === true

        if (cfg.mode === "shadow") {
          // fire and log: nothing awaited, event untouched → zero added latency, zero behaviour change
          void (async () => {
            const session = await ctx.session.get({ sessionID }).catch(() => undefined)
            const agent = seen(sessionID, session)
            const skip = core.applicable({ root: !session?.parentID, agent, homeAgent })
            if (skip) { passed(id, { ...session, id: sessionID }, agent); return }
            const judged = await judge({ sessionID, messageID: event.messageID, text, files, agents, skills, override, busy: busyNow, loopActive: loopActive(session?.location?.directory) })
            ledger(row(id, event, text, session, cfg.mode, judged, { agent, agentDefault: !session?.agent, applied: false, hookMs: 0, decideMs: Date.now() - started }))
            if (judged.hard && SHADOW_HARD.has(judged.hard) && !judged.verdict) void shadowVerdict(id, sessionID, text, judged, busyNow, loopActive(session?.location?.directory))
            remember(sessionID, { id, route: judged.route, text, ts: started, applied: false, layer: judged.layer }, judged)
          })().catch(error => ledger({ at: "shadow.error", id, sessionID, error: String(error).slice(0, 200) }))
          return
        }

        // enforce
        await locked(sessionID, async () => {
          const session = await ctx.session.get({ sessionID })
          const agent = seen(sessionID, session)
          const skip = core.applicable({ root: !session?.parentID, agent, homeAgent })
          const homeModel = await homeKey()
          let current = modelKey(session.model)
          if (skip) {
            // Another primary with the picker entry "Auto" picked: the one rule is "this turn runs on the `orchestrator`
            // row", no gate, no mark. Same provider → the resolve hook does it per request. Another provider → no such
            // model exists there and a request cannot cross providers (seen live: "Model auto isn't included in …") →
            // the session is switched to the row's model, once.
            if (!session?.parentID && isAuto(current) && await isPin(current) && homeModel && provider(homeModel) !== provider(current)) {
              try {
                await ctx.session.switchModel({ sessionID, model: (await homeRef())! })
                ledger({ at: "auto-pick", id, sessionID, agent, model: homeModel, from: current })
              } catch (error) { ledger({ at: "auto-pick.error", id, sessionID, agent, from: current, error: String(error).slice(0, 160) }) }
            }
            passed(id, { ...session, id: sessionID }, agent); return
          }
          const own = owned.get(sessionID)
          const isOwned = Boolean(own?.weak && current === own.weak.split("#")[0])
          let isHomed = Boolean(own?.home && current === own.home)
          if (own && !isOwned && !isHomed) { owned.delete(sessionID); saveOwned(sessionID) } // the human picked something else meanwhile
          // On `auto` the model picker decides NOTHING: the models are the Roles rows. The session's own model is either
          // nothing / the pin (= the model of the `auto` agent, the picker entry; a virtual "Auto" entry when the config
          // has one) / home / a model the gate itself put there. Anything else — a hand pick, the model the app opened
          // the session with, a model with no sign-in — is put back at once, silently for the reply (one ledger row
          // `rehome` + cause; the platform writes its "model switched" line), and the gate works as usual.
          await placeAuto()
          const basePin = await baseKey(), pin = await pinKey()
          const pinned = Boolean(pin && homeModel && pin !== homeModel && provider(pin) === provider(homeModel)) // pin is resolved per request
          // the orchestrator row sits on another provider than the session's "Auto" entry (or than the agent's, for a
          // session with no model) → one switch to the "Auto" entry of the row's provider
          if (pinned && current !== pin && (isHomed || (current ? await isPin(current) : provider(pin) !== provider(basePin)))) {
            try {
              await ctx.session.switchModel({ sessionID, model: modelRef(pin!) })
              ledger({ at: "pin", id, sessionID, model: pin, from: current })
              owned.delete(sessionID); saveOwned(sessionID)
              current = pin; isHomed = false
            } catch (error) { ledger({ at: "pin.error", id, sessionID, from: current, error: String(error).slice(0, 160) }) }
          }
          const foreign = Boolean(current && homeModel && !isOwned && !isHomed && (pinned ? current !== pin : current !== homeModel))
          if (foreign) {
            const cause = await pickCause(sessionID, current!)
            const to = pinned ? pin! : homeModel!
            try {
              await ctx.session.switchModel({ sessionID, model: pinned ? modelRef(pin!) : (await homeRef())! })
              ledger({ at: "rehome", id, sessionID, model: to, from: current, cause })
              if (pinned) owned.delete(sessionID); else owned.set(sessionID, { home: homeModel! })
              saveOwned(sessionID)
              current = to
            } catch (error) { ledger({ at: "rehome.error", id, sessionID, from: current, cause, error: String(error).slice(0, 160) }) }
          }
          // home row on another provider than the base → the session itself is put on home, once (one "Model selected" line);
          // same provider → nothing here, the resolve hook overrides each request.
          if (homeModel && current !== homeModel && (isHomed || ((!current || current === pin) && provider(homeModel) !== provider(pin)))) {
            try {
              await ctx.session.switchModel({ sessionID, model: (await homeRef())! })
              ledger({ at: "home", id, sessionID, model: homeModel, from: current })
              owned.set(sessionID, { home: homeModel }); saveOwned(sessionID)
              current = homeModel
            } catch (error) { ledger({ at: "home.error", id, sessionID, error: String(error).slice(0, 160) }) }
          }
          const known = event.messageID ? byMessage.get(event.messageID) : undefined
          const judged = known ?? await judge({ sessionID, messageID: event.messageID, text, files, agents, skills, override, busy: busyNow, loopActive: loopActive(session?.location?.directory) })
          if (event.messageID && !known) { byMessage.set(event.messageID, judged); cap(byMessage) }
          // admitted into a running turn: the terminal event of that turn will be booked on THIS decision, so the
          // previous one gets its closing row here (else it has no outcome row at all)
          if (busyNow && judged.prev && !known) ledger({ at: "outcome", id: judged.prev.id, sessionID, route: judged.prev.route, end: "superseded", by: id, wallMs: started - judged.prev.ts })
          const pick = await targetFor(judged.route)
          const fits = !pick || core.fitsResponse({ size: size.get(sessionID), window: (await models()).get(pick.split("#")[0])?.window })
          const how = fits ? core.reach({ target: pick, current, home: homeModel }) : null
          const step = core.plan({ mode: cfg.mode, route: judged.route, agent, busy: busyNow, how, owned: isOwned, homeAgent })
          let route = step.route, note = !fits && step.note === "no-weak-route" ? "weak-window" : step.note ?? null, applied = true
          // This message is steered into a running weak turn that has not answered yet: its text travels with this one
          // (label `carry` → a tail line in every strong request, see gate-core `carryMessages`), so no question is lost.
          // A queued message waits for the running turn to end, so nothing is carried for it.
          const cut = busyNow && !known && event.delivery === "steer" ? response.get(sessionID) : undefined
          if (cut && judged.prev?.id === cut.id && judged.prev.text) {
            judged.carry = String(judged.prev.text).slice(0, core.DEFAULTS.carryChars)
            ledger({ at: "carry", id, sessionID, from: judged.prev.id, chars: judged.carry.length })
          }
          response.delete(sessionID) // every admitted message owns the next request
          for (const action of step.actions) {
            try {
              if (action === "restore") {
                const model = own!.back ?? (pinned ? modelRef(pin!) : await homeRef()) // no model of its own before → the picker entry again
                if (!model) throw new Error("home model unknown")
                await ctx.session.switchModel({ sessionID, model })
                owned.delete(sessionID); saveOwned(sessionID)
                ledger({ at: "restore", id, sessionID, model: modelKey(model), from: current })
              } else if (action === "switch") {
                await ctx.session.switchModel({ sessionID, model: modelRef(pick!) })
                owned.set(sessionID, { weak: pick!, back: isOwned ? own!.back : isHomed || current !== modelKey(session.model) ? null : session.model ?? null }); saveOwned(sessionID)
                ledger({ at: "switch", id, sessionID, model: pick, from: current })
              } else if (action === "weak") {
                response.set(sessionID, { id, at: Date.now(), role: "response", pick: pick!, how: how!, model: how === "override" ? undefined : pick }); cap(response)
              }
            } catch (error) {
              // a failed switch never blocks admission: the message runs on whatever the session is on, as a normal (harness) turn
              applied = false; note = `${action}-failed: ${String(error).slice(0, 160)}`
              route = core.HARNESS
              response.delete(sessionID)
              break
            }
          }
          // authorship mark of the reply to this message, fixed now and stored with the message (see gate-core `markMessages`)
          const by = route === core.RESPONSE ? pick! : await homeFull()
          const directory = session?.location?.directory, loopWord = core.loopCommandOf(text)
          if (loopWord === "goal" || loopWord === "resume") direct(sessionID, directory, true, `/loop ${loopWord}`)
          else if (loopWord === "clear") direct(sessionID, directory, false, "/loop clear")
          const byName = await nameOf(by)
          const { part, signedPart, arrangement } = partOf(core.ROLE[route], by, byName)
          const mark = core.markLine(core.ROLE[route], byName, loopSuffixOf(sessionID, directory), part, arrangement)
          // a message about the loop in a session that does not direct it: the orchestrator is told who does (request-only tail)
          let elsewhere: { id: string; title?: string } | undefined
          const director = directorOf(directory)
          if (route === core.HARNESS && director && director !== sessionID && (loopWord !== null || judged.cat === core.CATEGORY.c) && loopState(directory)) {
            const title = (await ctx.session.get({ sessionID: director }).catch(() => undefined))?.title
            elsewhere = { id: director, ...(typeof title === "string" && title.trim() ? { title: title.replace(/[\[\]\n\r`]/g, " ").trim().slice(0, 60) } : {}) }
          }
          const turn = response.get(sessionID)
          if (turn) { turn.mark = mark; turn.part = signedPart } // turn.part gates the self-description block (signed only); the mark above carries `part` either way
          const label = { id, route, conf: judged.conf, source: judged.source, mode: cfg.mode, mark, ...(judged.cat ? { cat: judged.cat } : {}), ...(judged.carry && route === core.HARNESS ? { carry: judged.carry } : {}), ...(elsewhere ? { director: elsewhere } : {}) }
          try { event.metadata = { ...event.metadata, gate: label } } catch {}
          ledger(row(id, event, text, session, cfg.mode, { ...judged, route }, { agent, agentDefault: !session.agent, decided: judged.route, role: core.ROLE[route] ?? null, target: route === core.HARNESS ? homeModel : pick ?? null, how: route === core.HARNESS ? null : how, applied, note, actions: step.actions, hookMs: Date.now() - started }))
          remember(sessionID, { id, route, text, ts: started, applied, dir: session?.location?.directory, escalated: Boolean((event.metadata as any)?.gateEscalated), layer: judged.layer }, judged)
          if (!known && judged.hard && SHADOW_HARD.has(judged.hard) && !judged.verdict) void shadowVerdict(id, sessionID, text, judged, busyNow, loopActive(session?.location?.directory))
        })
      } catch (error) {
        // DOCS: a failing prompt hook means the prompt is not admitted — nothing may escape
        ledger({ at: "hook.error", sessionID: event?.sessionID, error: String(error).slice(0, 300) })
      }
    })

    // Weak turn, part 1: this request's model → the weak model when it is on the same provider. Per-request only: the session's
    // agent/model are untouched, no switch item is written, the reply is stored under the weak model's name.
    await ctx.session.hook("experimental.model.resolve", async (event: any) => {
      try {
        const from = modelKey(event.model)
        if (event.agent !== homeAgent) {
          // the virtual picker entry (`<provider>/auto`) picked on another primary: no such model exists → the orchestrator row
          if (isAuto(from) && await isPin(from)) { const home = await homeRef(); if (home && modelKey(home) !== from && home.providerID === event.model?.providerID) event.model = home }
          return
        }
        if (event.kind !== "primary") {
          // the pin is a picker entry, not a model to call: compaction / generate requests of `auto` run on home
          const home = await homeRef()
          if (home && await isPin(from) && from !== modelKey(home) && event.model?.providerID === home.providerID) event.model = home
          return
        }
        const turn = turnOf(event.sessionID)
        if (turn?.how === "override") {
          const target = modelRef(turn.pick)
          const ok = event.model?.providerID === target.providerID
          if (ok) event.model = target
          if (turn.model === undefined) ledger({ at: "override", id: turn.id, sessionID: event.sessionID, role: turn.role, from, model: ok ? turn.pick : null, note: ok ? null : "no-route" })
          turn.model = ok ? turn.pick : null
          return
        }
        if (turn && turn.how !== "home") return // switched turn: the session model already is the weak model
        // Not a weak turn. A session with no model of its own takes the model of its LAST ANSWER as the base (seen live:
        // the turn after an overridden one ran on the weak model) → put the home model back for this request.
        const home = await homeRef()
        if (!home || from === modelKey(home) || event.model?.providerID !== home.providerID) return
        const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined)
        // the pin (picker entry of `auto`) counts as "no model of its own"
        if (session && !session.parentID && (!session.model || (modelKey(session.model) !== modelKey(home) && await isPin(modelKey(session.model))))) event.model = home
      } catch (error) { ledger({ at: "resolve.error", sessionID: event?.sessionID, error: String(error).slice(0, 200) }) }
    })

    // Weak turn, part 2: no tools, the weak prompt instead of the home agent's, no reasoning parts (S5). Outgoing request
    // only — stored history and the strong model's cache prefix are not touched.
    await ctx.session.hook("context", async (event: any) => {
      core.normLabels(event.messages)
      try {
        learn(event.sessionID, event.agent)
        if (event.agent === homeAgent || event.agent === core.DEFAULTS.manualAgent) core.loopCommandMessages(event.messages) // what a `/loop …` command means, also on the manual primary
        if (event.agent !== homeAgent) return
        core.markMessages(event.messages) // every request of `auto`, weak or strong: the same bytes each time
        const turn = turnOf(event.sessionID)
        if (!turn?.model) {
          core.hintMessages(event.messages) // advisory category of each strong message, from its stored label
          core.carryMessages(event.messages) // text of a weak message this one overtook, from its stored label
          core.directorMessages(event.messages) // the loop of this project is directed from another session, from the stored label
          // strong request: the exact line of rule 5, so the model copies it instead of deriving a name. One constant
          // system part per answering model → the cached prefix is the same on every strong turn.
          if (cfg.mode === "enforce" && Array.isArray(event.system) && event.model?.id) {
            const depthKey = `${event.model.providerID}/${event.model.id}`, depthName = await nameOf(depthKey)
            // the picker entry `<provider>/auto` is not a model: it runs the model of the depth row, and consent
            // is bound to that model. The displayed name is bound to it too: the entry's own catalog name is
            // static (seen live: session on `auto`, Depth row = sonnet, mark said `Depth · Fable 5.2`)
            const signKey = isAuto(depthKey) ? (await homeKey()) ?? depthKey : depthKey
            const signName = isAuto(depthKey) ? await nameOf(signKey) : undefined
            const displayName = core.depthDisplayName({ entry: depthKey, entryName: depthName, resolvedName: signName })
            if (isAuto(depthKey) && depthName !== displayName) ledger({ at: "mark-mismatch", sessionID: event.sessionID, entry: depthKey, entryName: depthName, model: signKey, name: displayName })
            // The part this request signs with is the role that actually answers it, not this
            // branch: a request run on the Response-row model — picked, or the gate's
            // quick-answer switch not yet restored (a synthetic follow-on after a quick
            // answer, seen live signed `Ester · Depth · <Response model>`) — signs Response
            // and must not be handed the orchestrator's line or `[mark:]` tails.
            const role = core.answeringRole({ model: signKey, response: (await roleRows()).weak, depth: await homeKey(), ownedResponse: owned.get(event.sessionID)?.weak })
            const { part, signedPart, arrangement } = partOf(role, signKey, displayName)
            // a named charter and a strong model that is not on it: said once per model in the decision log
            if (!signedPart && esterState().named && !esterSeen.has(`unsigned ${signKey}`)) { esterSeen.add(`unsigned ${signKey}`); ledger({ at: "ester-unsigned", role, model: signKey, asked: signKey, name: displayName, signed: Object.keys(esterState().signed ?? {}) }) }
            const line = core.markLine(role, displayName, "", part, arrangement)
            // in a loop the line also says where the loop stands NOW: handed over at the end of the human message
            const dir = last.get(event.sessionID)?.dir ?? (await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined))?.location?.directory
            const liveLine = line + loopSuffixOf(event.sessionID, dir)
            if (role === "response") {
              if (signedPart) core.esterMessages(event.messages, esterState()) // the charter's paragraph, by the road that reaches every provider
              event.system.push({ type: "text", text: core.RESPONSE_MARK_RULE(liveLine) + (signedPart ? `\n\n${core.esterBlock(esterState(), "response")}` : "") })
              // the exact line also rides at the end of the last user message (the road that
              // reaches providers ignoring `system`) — as a bare `[mark:]` tail, not the
              // quick-answer tail: this turn keeps its tools, only its signature is Response
              for (let index = (event.messages?.length ?? 0) - 1; index >= 0; index--) {
                const message = event.messages[index]
                if (message?.role !== "user") continue
                const tail = { type: "text", text: core.markTail(liveLine) }
                event.messages[index] = { ...message, content: typeof message.content === "string" ? [{ type: "text", text: message.content }, tail] : [...(message.content ?? []), tail] }
                break
              }
            } else {
              if (signedPart) core.esterMessages(event.messages, esterState()) // the charter's paragraph, by the road that reaches every provider
              event.system.push({ type: "text", text: core.DEPTH_MARK_RULE(line) + (signedPart ? `\n\n${core.esterBlock(esterState(), "deep")} ${core.esterDepthNote(esterState())}` : "") })
              // cycle-change STATUS link: the core hands it over only for a live cycle mark in a loop-directing
              // session (loopSuffixOf is "" otherwise → no link outside the loop); a failure here → no link, mark intact
              let statusPath: string | null = null
              try { const root = dir ? loopRoot(dir) : undefined; if (root) statusPath = join(root, "loop", "STATUS.md") } catch {}
              core.markTailMessages(event.messages, liveLine, part, statusPath)
            }
          }
          return
        }
        for (const message of event.messages ?? []) {
          if (!Array.isArray(message.content)) continue
          message.content = message.content.filter((part: any) => part?.type !== "reasoning")
          // roles.ts stores its role instruction ("ROLE: orchestrator … one `subagent` call") as a system item of the
          // session; a weak turn of several requests met it mid-turn and told the human about it (seen live)
          if (message.role === "system") message.content = message.content
            .map((part: any) => typeof part?.text === "string" && part.text.includes(ROLE_ITEM_MARK) ? { ...part, text: part.text.replace(ROLE_ITEM, "").trim() } : part)
            .filter((part: any) => typeof part?.text !== "string" || part.text)
        }
        if (Array.isArray(event.messages)) event.messages = event.messages.filter((m: any) => !Array.isArray(m.content) || m.content.length > 0)
        // GATE_WEAK_READ: the turn keeps the read-only tools for `weakSteps` requests; the request after that has none,
        // says so, and the turn is handed to the orchestrator when it ends (cause `weak-cap`).
        const step = turn.steps = (turn.steps ?? 0) + 1
        const over = cfg.weakRead && step > cfg.weakSteps
        if (over && !capped.has(turn.id)) { capped.add(turn.id); cap(capped as any); ledger({ at: "weak-cap", id: turn.id, sessionID: event.sessionID, steps: step - 1 }) }
        if (event.tools && typeof event.tools === "object") {
          for (const name of Object.keys(event.tools)) if (!cfg.weakRead || over || !core.RESPONSE_TOOLS.includes(name)) delete event.tools[name]
          if (cfg.weakRead && step === 1) ledger({ at: "weak-tools", id: turn.id, sessionID: event.sessionID, tools: Object.keys(event.tools) })
        }
        if (Array.isArray(event.system) && event.system.length) {
          const first = event.system.find((part: any) => part?.type === "text") ?? event.system[0]
          const keep = (first?.metadata?.experimental?.instructions ?? []).filter((item: any) => /^core\/(date|environment)$/.test(item?.key ?? "")).map((item: any) => String(item.text ?? ""))
          event.system.splice(0, event.system.length, { ...first, text: [...(turn.part ? [core.esterBlock(esterState(), "response")] : []), core.responsePrompt(String(turn.pick ?? "").split("/")[0], { read: cfg.weakRead }), ...(turn.mark ? [core.RESPONSE_MARK_RULE(turn.mark)] : []), ...keep].join("\n\n") })
        }
        // Some providers build the system prompt themselves and ignore this hook's `system` (seen live: `claude-agent`
        // — a weak Haiku turn still read the whole orchestrator prompt). The same rule therefore also rides at the end
        // of the human message of THIS request (request only: stored history and later requests never carry it).
        const messages = event.messages
        if (turn.part) core.esterMessages(messages, esterState()) // the same text as in a long request, same place
        for (let index = (messages?.length ?? 0) - 1; index >= 0; index--) {
          const message = messages[index]
          if (message?.role !== "user") continue
          const tail = { type: "text", text: core.RESPONSE_TAIL(turn.mark, { read: cfg.weakRead, capped: over }) }
          messages[index] = { ...message, content: typeof message.content === "string" ? [{ type: "text", text: message.content }, tail] : [...(message.content ?? []), tail] }
          break
        }
      } catch (error) { ledger({ at: "context.error", sessionID: event?.sessionID, weak: Boolean(turnOf(event?.sessionID)), error: String(error).slice(0, 200) }) }
    })

    // /strong [text]: the previous decision was too low → one-turn override, re-submit to the harness
    await ctx.command?.transform?.((editor: any) => {
      // /loop <text> | pause | resume | clear | (bare) — the set of the native /goal. The command as typed is stored as
      // the human message; the orchestrator gets its meaning as a request-only tail (gate-core `loopCommandMessages`).
      // Strong by the hard rule for `/` messages.
      editor.add({
        name: "loop",
        description: "Improvement loop: /loop <goal or direction> (set it and start), /loop pause, /loop resume, /loop clear (end early, history kept), /loop (status)",
        execute: async ({ sessionID, prompt, delivery }: any) => {
          try { await ctx.session.prompt({ sessionID, text: `/loop ${String(prompt?.text ?? "").trim()}`.trim(), delivery }) }
          catch (error) { ledger({ at: "loop-command.error", sessionID, error: String(error).slice(0, 200) }) }
        },
      })
      editor.add({
        name: "strong",
        description: "Gate override: redo the previous message through the orchestrator (harness route)",
        execute: async ({ sessionID, prompt, delivery }: any) => {
          try {
            const session = await ctx.session.get({ sessionID }).catch(() => undefined)
            if ((session?.agent ?? defaultAgent()) !== homeAgent) return // gate is off on every other agent
            const previous = last.get(sessionID)
            let text = typeof prompt?.text === "string" && prompt.text.trim() ? prompt.text.trim() : previous?.text
            if (!text) {
              const messages = await ctx.session.context({ sessionID }).catch(() => []) as any[]
              const human = [...messages].reverse().find(message => (message.type ?? message.role) === "user")
              text = typeof human?.text === "string" ? human.text
                : Array.isArray(human?.content) ? human.content.map((part: any) => part?.text ?? "").join("") : undefined
            }
            text = (text ?? "").trim()
            misroute({ signal: "/strong", sessionID, decision: previous?.id ?? null, route: previous?.route ?? null, corrected: core.HARNESS,
              text: cfg.logText ? text.slice(0, 4000) : undefined })
            if (!text) return
            overrides.set(sessionID, Date.now())
            await ctx.session.prompt({ sessionID, text, metadata: { gateOverride: "strong" }, delivery })
          } catch (error) { overrides.delete(sessionID); ledger({ at: "strong.error", sessionID, error: String(error).slice(0, 200) }) } // a re-send that failed must not force the NEXT message strong
        },
      })
    })

    const outcomePending = new Map<string, any>() // journal-v2: outcome rows awaiting their turn tokens (enriched in `measure` below)
    // Context size after each gated turn. Strong context cap = STEP compaction: at the threshold ONE compaction is
    // requested (runs at the next step boundary) — one cache miss per compaction; a per-message sliding trim would miss
    // the cache on every turn. 2.5.1's own auto-compaction is per model window minus the global `compaction.buffer`,
    // with no per-agent or per-route limit, so the cap is kept here.
    const measure = async (sessionID: string) => {
      try {
        const messages = await ctx.session.context({ sessionID }) as any[]
        const answer = [...(messages ?? [])].reverse().find(message => (message.type ?? message.role) === "assistant" && message.tokens)
        const tokens = core.requestTokens(answer?.tokens)
        size.set(sessionID, tokens); cap(size)
        // journal-v2: append the same outcome id enriched with the turn's tokens (reader sums tokens by route;
        // the enriched row carries end/wallMs again so the later row fully replaces the plain one for readers)
        const pending = outcomePending.get(last.get(sessionID)?.id ?? "")
        if (pending && answer?.tokens) {
          ledger({ at: "outcome", ...pending, tokens: { input: answer.tokens.input ?? 0, output: answer.tokens.output ?? 0, cacheRead: answer.tokens.cache?.read ?? 0, cacheWrite: answer.tokens.cache?.write ?? 0 } })
          outcomePending.delete(pending.id)
        }
        if (!cfg.ctxCap || tokens < cfg.ctxCap) { compacting.delete(sessionID); return }
        if (compacting.has(sessionID) || busy.get(sessionID)) return
        compacting.add(sessionID)
        await ctx.session.compact({ sessionID })
        ledger({ at: "compact", sessionID, tokens, cap: cfg.ctxCap })
      } catch (error) { ledger({ at: "compact.error", sessionID, error: String(error).slice(0, 160) }) }
    }

    // Auto-escalation: the weak model answered with the marker line `[[deeper]]` (it needs a file, an action, or
    // is unsure) → the SAME human text is re-sent as a strong turn. One hop: the re-sent message is an override turn
    // (no classifier, never weak), and a decision is escalated at most once. The re-send happens in the same
    // session, so the strong turn keeps the human's first message and the whole history up to the hand-over —
    // including the weak turn's one short why-line before the marker (kept in the ledger row below as `why`).
    const escalated = new Set<string>()
    // Same hop when the weak turn FAILED (seen live: `response` row set to a free model → 429 "Free usage limit reached",
    // the human got an error and no answer): the message goes to the orchestrator, cause `weak-failed`. Never on an
    // interrupt (the human stopped it).
    const escalate = async (sessionID: string, decision: Decision, failed = false) => {
      try {
        if (escalated.has(decision.id) || !decision.text) return
        const overCap = capped.has(decision.id), denied = loopDenied.has(decision.id)
        let why = ""
        if (!failed && !overCap && !denied) {
          const messages = await ctx.session.context({ sessionID }) as any[]
          const answer = [...(messages ?? [])].reverse().find(message => (message.type ?? message.role) === "assistant")
          const text = (answer?.content ?? []).filter((part: any) => part?.type === "text").map((part: any) => String(part.text ?? "")).join("")
          if (!core.isEscalation(text)) return
          why = text.split("\n").map(line => line.trim()).filter(line => line && !core.MARK.test(line) && line.replace(/^[`"«\s]+|[`"»\s.!…]+$/g, "").toLowerCase() !== core.ESCALATE && line.replace(/^[`"«\s]+|[`"»\s.!…]+$/g, "").toLowerCase() !== "[[handover]]").join(" ").slice(0, 400)
        }
        if (last.get(sessionID)?.id !== decision.id) return // the human already wrote something else
        escalated.add(decision.id); cap(escalated as any)
        decision.escalated = true // the next classifier prompt carries prev_hop=1 for this session
        ledger({ at: "escalate", id: decision.id, sessionID, from: core.RESPONSE, to: core.HARNESS, layer: decision.layer ?? null, hop: 1, cause: failed ? "weak-failed" : denied ? "weak-loop" : overCap ? "weak-cap" : "weak-asked", ...(why ? { why } : {}) })
        misroute({ signal: failed ? "weak-failed" : denied ? "weak-loop" : overCap ? "weak-cap" : "weak-escalated", sessionID, decision: decision.id, route: core.RESPONSE, corrected: core.HARNESS, text: cfg.logText ? decision.text.slice(0, 4000) : undefined })
        overrides.set(sessionID, Date.now())
        await ctx.session.prompt({ sessionID, text: decision.text, metadata: { gateOverride: "strong", gateEscalated: decision.id } })
      } catch (error) { overrides.delete(sessionID); ledger({ at: "escalate.error", id: decision.id, sessionID, error: String(error).slice(0, 160) }) }
    }

    // busy map + end of the weak turn + outcome half of the ledger row
    const controller = new AbortController()
    const onEvent = (event: any) => {
      const type: string = event?.type ?? ""
      if (!type.startsWith("session.execution.")) return
      const sessionID = (event.data ?? event.properties)?.sessionID
      if (!sessionID) return
      if (type === "session.execution.started") { busy.set(sessionID, true); cap(busy); return }
      if (!TERMINAL.test(type)) return
      busy.set(sessionID, false)
      const decision = last.get(sessionID)
      if (decision) {
        const outcomeRow = { id: decision.id, sessionID, route: decision.route, end: type.slice("session.execution.".length), wallMs: Date.now() - decision.ts }
        ledger({ at: "outcome", ...outcomeRow })
        outcomePending.set(decision.id, outcomeRow); cap(outcomePending as any)
      }
      // a weak message admitted after this event was created owns the session now
      const created = typeof event.created === "number" ? event.created : Date.now()
      if ((response.get(sessionID)?.at ?? Infinity) <= created) response.delete(sessionID)
      if (decision && cfg.mode === "enforce") void measure(sessionID)
      if (decision && cfg.mode === "enforce" && decision.route === core.RESPONSE && (type.endsWith(".succeeded") || type.endsWith(".failed"))) void escalate(sessionID, decision, type.endsWith(".failed"))
    }
    // The stream ending while the plugin lives = no busy map, no outcome rows, no escalation: subscribe again, after a
    // pause that doubles up to `resubscribeMaxMs` and starts over once an event arrives. The busy map is kept as it was
    // (a session stuck on "busy" only means strong turns until its next turn ends).
    if (ctx.event?.subscribe) void (async () => {
      let pause = core.DEFAULTS.resubscribeMs
      while (!controller.signal.aborted) {
        let failure: unknown
        try {
          for await (const event of ctx.event.subscribe({ signal: controller.signal }) as AsyncIterable<any>) { pause = core.DEFAULTS.resubscribeMs; onEvent(event) }
        } catch (error) { failure = error }
        if (controller.signal.aborted) return
        ledger({ at: "events.end", ...(failure ? { error: String(failure).slice(0, 200) } : {}), retryMs: pause })
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, pause); (timer as any).unref?.()
          controller.signal.addEventListener("abort", () => { clearTimeout(timer); resolve() }, { once: true })
        })
        pause = Math.min(pause * 2, core.DEFAULTS.resubscribeMaxMs)
        if (!controller.signal.aborted) ledger({ at: "events.resubscribe" })
      }
    })()

    return () => { clearInterval(autoTimer); controller.abort(); roleLookups.delete(roleLookup); denials.delete(onDenied) }
  },
})
