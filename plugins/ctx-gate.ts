import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

// context-mode saves tokens by replacing every tool output over 4 KB with a short fragment + a `ctx_search` handle,
// denying unbounded reads of large files and adding its own instructions to the system prompt.
// That is wanted where tokens are expensive (primary agents: orchestrator, the human's own session) and harmful for
// workers: roles.ts denies them ctx_* tools, so a worker gets a fragment plus a handle it may not follow.
// This plugin loads context-mode itself and lets its hooks run for primary agents only; subagents see raw output.
// Switch = opencode.json: while its `plugin` list still names context-mode, this file does nothing (old behaviour,
// no double load); remove that entry and the gate takes over. The MCP entry stays either way.
// Off (context-mode for everyone, as before): OPENCODE_CTX_GATE=0.

const CONTEXT_MODE = process.env.OPENCODE_CTX_PLUGIN || "/usr/local/lib/node_modules/context-mode/opencode/plugin.js"
const WORKER_NAME = /^builder(?:-|$)|^(?:general|explore|probe)$/

type Ctx = {
  agent?: { get?: (input: unknown) => Promise<unknown> }
  session: { get: (input: { sessionID: string }) => Promise<{ agent?: string }>; hook: (name: string, fn: (event: any) => unknown) => unknown }
  tool: { hook: (name: string, fn: (event: any) => unknown) => unknown }
  location: { directory: string }
}

// true = this agent is a worker: context-mode stays out of its way.
export const workerCheck = (ctx: Ctx) => {
  const cache = new Map<string, Promise<boolean>>()
  const byMode = async (agent: string) => {
    try {
      const raw = await ctx.agent?.get?.({ agentID: agent, location: { directory: ctx.location.directory } }) as any
      const mode = raw?.mode ?? raw?.data?.mode
      if (typeof mode === "string") return mode === "subagent"
    } catch {}
    return WORKER_NAME.test(agent)
  }
  return async (event: { sessionID?: string; agent?: string }) => {
    let agent = event.agent
    if (!agent && event.sessionID) {
      try { agent = (await ctx.session.get({ sessionID: event.sessionID })).agent } catch {}
    }
    if (!agent) return false
    let known = cache.get(agent)
    if (!known) cache.set(agent, known = byMode(agent))
    return known
  }
}

const GATED_TOOL = new Set(["execute.before", "execute.after"])
// A gate-response (quick-answer) turn keeps context-mode out of its tool hooks: its read/grep results are already
// bounded by roles.ts (offset+limit ≤200 lines/call, ≤4 reads per turn, project paths only), and context-mode's
// one-read limit would otherwise deny every large report with advice to use ctx_* tools the turn does not hold.
// The one ctx_* tool a Response turn holds is ctx_execute, restricted by roles.ts to the TinyFish web allowlist.
const isResponseTurn = (event: { sessionID?: string; agent?: string }) => {
  try {
    const roleOf = (globalThis as { __gateRole?: (sessionID: string) => string | undefined }).__gateRole
    return typeof event?.sessionID === "string" && roleOf?.(event.sessionID) === "weak"
  } catch { return false }
}
const GATED_SESSION = new Set(["context", "generate"])
const CONTROL_OUTPUT = new Set(["loop", "subagent", "subagent_log", "question"])

export const gate = (ctx: Ctx) => {
  const isWorker = workerCheck(ctx)
  const part = <T extends object>(target: T, gated: Set<string>, responseSkip = false) => new Proxy(target, {
    get(object, key) {
      const value = Reflect.get(object, key)
      if (key === "hook") return (name: string, fn: (event: any) => unknown) =>
        (value as Function).call(object, name, gated.has(name) ? async (event: any) =>
          (target === ctx.tool && name === "execute.after" && CONTROL_OUTPUT.has(event.tool)) || (responseSkip && isResponseTurn(event)) || await isWorker(event)
            ? undefined : fn(event) : fn)
      return typeof value === "function" ? value.bind(object) : value
    },
  })
  const tool = part(ctx.tool, GATED_TOOL, true)
  const session = part(ctx.session, GATED_SESSION)
  return new Proxy(ctx, {
    get(object, key) {
      if (key === "tool") return tool
      if (key === "session") return session
      const value = Reflect.get(object, key)
      return typeof value === "function" ? value.bind(object) : value
    },
  })
}

// context-mode still loaded by the config itself → stay out.
export const listedInConfig = (directory = process.env.OPENCODE_CONFIG_DIR || join(homedir(), ".config", "opencode")) => {
  try {
    const plugins = JSON.parse(readFileSync(join(directory, "opencode.json"), "utf8")).plugin
    return Array.isArray(plugins) && plugins.some(entry => /context-mode/.test(Array.isArray(entry) ? String(entry[0]) : String(entry)))
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT"
  }
}

export default {
  id: "ctx-gate",
  async setup(ctx: Ctx) {
    if (!existsSync(CONTEXT_MODE) || listedInConfig()) return
    const plugin = (await import(CONTEXT_MODE)).default as { setup: (ctx: unknown) => Promise<unknown> }
    return plugin.setup(process.env.OPENCODE_CTX_GATE === "0" ? ctx : gate(ctx))
  },
}
