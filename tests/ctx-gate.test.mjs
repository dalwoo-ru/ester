import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

const { gate, listedInConfig } = await import(new URL("../plugins/ctx-gate.ts", import.meta.url))

const fakeCtx = (modes) => {
  const hooks = { tool: new Map(), session: new Map() }
  return {
    hooks,
    location: { directory: "/p" },
    agent: { get: async ({ agentID }) => { if (!(agentID in modes)) throw new Error("unknown"); return { mode: modes[agentID] } } },
    session: {
      marker: "s",
      get: async ({ sessionID }) => ({ agent: sessionID === "ses-builder" ? "builder" : "orchestrator" }),
      hook(name, fn) { assert.equal(this.marker, "s"); hooks.session.set(name, fn) },
    },
    tool: { hook(name, fn) { hooks.tool.set(name, fn) }, transform: async () => "kept" },
  }
}

test("context-mode hooks run for primary agents, are skipped for subagents", async () => {
  const ctx = fakeCtx({ orchestrator: "primary", "builder": "subagent", custom: "subagent" })
  const gated = gate(ctx)
  const seen = []
  for (const name of ["execute.before", "execute.after"]) gated.tool.hook(name, event => { seen.push(`${name}:${event.agent ?? event.sessionID}`) })
  for (const name of ["context", "generate", "prompt"]) gated.session.hook(name, event => { seen.push(`${name}:${event.agent}`) })
  assert.equal(await gated.tool.transform(), "kept", "other members pass through")
  assert.equal(gated.location.directory, "/p")

  for (const agent of ["orchestrator", "builder", "custom"]) {
    await ctx.hooks.tool.get("execute.before")({ agent })
    await ctx.hooks.tool.get("execute.after")({ agent })
    await ctx.hooks.session.get("context")({ agent })
    await ctx.hooks.session.get("generate")({ agent })
    await ctx.hooks.session.get("prompt")({ agent })
  }
  assert.deepEqual(seen, [
    "execute.before:orchestrator", "execute.after:orchestrator", "context:orchestrator", "generate:orchestrator", "prompt:orchestrator",
    "prompt:builder", "prompt:custom",
  ])
})

test("agent is taken from the session when the event has none; unknown agent falls back to the name", async () => {
  const ctx = fakeCtx({ orchestrator: "primary" })
  const gated = gate(ctx)
  const seen = []
  gated.tool.hook("execute.after", event => { seen.push(event.sessionID ?? event.agent) })
  await ctx.hooks.tool.get("execute.after")({ sessionID: "ses-builder" }) // builder: agent.get throws → name rule
  await ctx.hooks.tool.get("execute.after")({ sessionID: "ses-main" })
  await ctx.hooks.tool.get("execute.after")({ agent: "builder-legacy" })
  await ctx.hooks.tool.get("execute.after")({ agent: "someone-new" })
  await ctx.hooks.tool.get("execute.after")({})
  assert.deepEqual(seen, ["ses-main", "someone-new", undefined])
})

test("primary control tool outputs bypass context-mode after hook", async () => {
  const ctx = fakeCtx({ orchestrator: "primary" })
  const gated = gate(ctx)
  const seen = []
  gated.tool.hook("execute.after", event => { seen.push(event.tool); event.result = "ctx_search stub" })
  gated.tool.hook("execute.before", event => { seen.push(`before:${event.tool}`) })
  for (const tool of ["loop", "subagent", "subagent_log", "question"]) {
    const event = { agent: "orchestrator", tool, result: "x".repeat(10000) }
    await ctx.hooks.tool.get("execute.after")(event)
    assert.equal(event.result, "x".repeat(10000), tool)
  }
  const ordinary = { agent: "orchestrator", tool: "read", result: "original" }
  await ctx.hooks.tool.get("execute.after")(ordinary)
  await ctx.hooks.tool.get("execute.before")({ agent: "orchestrator", tool: "loop" })
  assert.equal(ordinary.result, "ctx_search stub")
  assert.deepEqual(seen, ["read", "before:loop"])
})

test("gate-response (weak) turn skips context-mode tool hooks so large project reads stay possible", async () => {
  const ctx = fakeCtx({ orchestrator: "primary" })
  const gated = gate(ctx)
  const seen = []
  globalThis.__gateRole = sessionID => sessionID === "ses-weak" ? "weak" : undefined
  try {
    gated.tool.hook("execute.before", event => { seen.push(`before:${event.tool}`) })
    gated.tool.hook("execute.after", event => { seen.push(`after:${event.tool}`) })
    gated.session.hook("context", event => { seen.push(`context:${event.sessionID ?? event.agent}`) })
    for (const tool of ["read", "grep"]) {
      const event = { sessionID: "ses-weak", agent: "auto", tool, result: "raw" }
      await ctx.hooks.tool.get("execute.before")(event)
      await ctx.hooks.tool.get("execute.after")(event)
      assert.equal(event.result, "raw")
    }
    await ctx.hooks.session.get("context")({ sessionID: "ses-weak" })
    await ctx.hooks.tool.get("execute.before")({ sessionID: "ses-main", agent: "auto", tool: "read" })
    assert.deepEqual(seen, ["context:ses-weak", "before:read"])
  } finally { delete globalThis.__gateRole }
})

test("gate stays out while the config itself still loads context-mode", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-gate-"))
  assert.equal(listedInConfig(dir), false, "no config")
  writeFileSync(join(dir, "opencode.json"), JSON.stringify({ plugin: ["/usr/local/lib/node_modules/context-mode"] }))
  assert.equal(listedInConfig(dir), true)
  writeFileSync(join(dir, "opencode.json"), JSON.stringify({ plugin: ["other"], mcp: { "context-mode": {} } }))
  assert.equal(listedInConfig(dir), false)
})

test("unreadable config makes gate stay out rather than double-load", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-gate-unreadable-"))
  mkdirSync(join(dir, "opencode.json"))
  assert.equal(listedInConfig(dir), true)
})
