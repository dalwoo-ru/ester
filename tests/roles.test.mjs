import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, linkSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"

const source = readFileSync(new URL("../plugins/roles.ts", import.meta.url), "utf8")
const temp = mkdtempSync(join(realpathSync(tmpdir()), "roles-test-"))
// Every log line of this run goes to a temp file, never to the live ~/.config/opencode/roles.log.
process.env.OPENCODE_ROLES_TRACE = join(temp, "roles.log")
const pluginPath = join(temp, "roles.ts")
writeFileSync(pluginPath, source
  .replace('import { Plugin } from "@opencode/plugin"', "const Plugin = { define: value => value }")
  .replace('import { Database } from "bun:sqlite"', "const Database = undefined"))
const { default: plugin } = await import(pathToFileURL(pluginPath))

const events = new Map()
const tools = new Map()
const project = join(temp, "project")
mkdirSync(project)
const hook = async (name, fn) => events.set(name, fn)
// ds-sync2: fake child sessions for the blocking `subagent` override.
const final = text => [{ type: "assistant", finish: "stop", content: [{ type: "text", text }] }]
const run = { created: [], prompts: [], waits: 0, messages: new Map(), reply: () => [], waiting: [], interrupted: [], hold: undefined, release: undefined }
const builtinSubagent = { name: "subagent", description: "built-in", options: { permission: "subagent", codemode: true } }
const registered = []
// n-open: event feed for the first plugin instance (inbox events release a blocking `subagent`).
const feed = { listeners: new Set(), emit(event) { for (const push of this.listeners) push(event) } }
const subscribeFeed = ({ signal } = {}) => (async function* () {
  const queue = []
  let wake
  const push = event => { queue.push(event); wake?.() }
  feed.listeners.add(push)
  signal?.addEventListener("abort", () => { feed.listeners.delete(push); wake?.() }, { once: true })
  while (!signal?.aborted) {
    while (queue.length) yield queue.shift()
    await new Promise(resolve => { wake = resolve })
  }
})()
const stop = await plugin.setup({
  location: { directory: project },
  model: { list: async () => ({ data: [] }) },
  event: { subscribe: subscribeFeed },
  session: {
    hook, get: async ({ sessionID }) => sessionID === "child" ? { agent: "builder", parentID: "human" }
      : run.messages.has(sessionID) ? run.created.find(item => item.id === sessionID)
      : { agent: "orchestrate", location: { directory: project } },
    create: async input => {
      const child = { ...input, id: `run${run.created.length + 1}` }
      run.created.push(child)
      run.messages.set(child.id, [])
      return child
    },
    prompt: async input => {
      run.prompts.push(input)
      run.messages.get(input.sessionID).push({ type: "user", text: input.text })
    },
    wait: async ({ sessionID }) => {
      run.waiting.push(sessionID)
      if (run.hold) await run.hold
      run.messages.get(sessionID).push(...run.reply(run.waits++))
    },
    context: async ({ sessionID }) => run.messages.get(sessionID) ?? [],
    interrupt: async ({ sessionID }) => {
      run.interrupted.push(sessionID)
      run.release?.()
      return { interrupted: true }
    },
    instructions: { entry: { put: async () => {}, remove: async () => {} } },
  },
  permission: { hook },
  tool: { hook, transform: async fn => fn({
    get: name => name === "subagent" ? builtinSubagent : undefined,
    add: tool => { registered.push(tool.name); tools.set(tool.name, tool) },
  }) },
})
process.on("exit", () => { stop(); rmSync(temp, { recursive: true, force: true }) })

const subagent = (input, context = { sessionID: "human", agent: "orchestrate" }) => tools.get("subagent").execute(input, context)
const ranRun = async (sessionID = "human") => {
  run.reply = () => final("ok")
  await subagent({ prompt: "x" }, { sessionID, agent: "orchestrate" })
}
async function before(agent, tool, input, sessionID = "test") {
  const event = { agent, tool, input, sessionID }
  await events.get("execute.before")(event)
  return event.input // ds-sync3: the hook may replace the input (assignment), not only mutate it
}
async function permission(agent, action, resources) {
  const event = { sessionID: "test", agent, action, resources }
  await events.get("evaluate")(event)
  return event.effect
}
async function shell(agent, command, { cwd = project } = {}) {
  const input = await before(agent, "bash", { command })
  return spawnSync("/bin/bash", ["-c", input.command], { cwd, encoding: "utf8" })
}
const macOnly = { skip: process.platform !== "darwin" }

test("subagent reports retain long error lists", async () => {
  const text = `ST=done\nERR=${"error\n".repeat(400)}last error`
  const event = { sessionID: "human", agent: "orchestrate", tool: "subagent", status: "completed", result: { content: text } }
  await events.get("execute.after")(event)
  assert.equal(event.result.content, text)
})

// Fixture shared by the tests below: a source file inside a local Git repo.
writeFileSync(join(project, "source"), "hello\n")
assert.equal(spawnSync("git", ["init", "-q"], { cwd: project }).status, 0)
mkdirSync(join(project, "scratchpad"))

test("file policy screens reads and shell but allows native grep/glob; ordinary builder work and heredocs survive", macOnly, async () => {
  writeFileSync(join(project, ".env"), "synthetic-secret\n")
  writeFileSync(join(project, ".env.example"), "example\n")
  symlinkSync(".env", join(project, "alias"))
  assert.equal(await permission("builder", "read", ["alias"]), "deny")
  assert.equal(await permission("builder", "read", [".env.example"]), "allow")
  assert.equal(await permission("builder", "grep", ["synthetic"]), "allow")
  assert.equal(await permission("builder", "glob", ["**/*"]), "allow")
  await assert.rejects(before("builder", "execute", { code: "" }))
  // Text .env screen fires before spawn: builder has no sandbox.
  for (const command of [
    `python3 -c 'print(open("."+"env").read())'`,
    "grep synthetic alias",
    "cat alias",
    "cat .ENV",
    "mv .env renamed",
    "ln .env hardalias && cat hardalias",
  ]) {
    await assert.rejects(before("builder", "bash", { command }), /secret env files/, command)
  }
  const heredoc = await shell("builder", "set -e\ncat <<'EOF'\nMention .env.local without opening it\nEOF\ncat .env.example")
  assert.equal(heredoc.status, 0, heredoc.stderr)
  assert.equal(heredoc.stdout, "Mention .env.local without opening it\nexample\n")
  assert.equal((await shell("builder", 'printf ok > made && python3 -c "assert open(\'made\').read() == \'ok\'"')).status, 0)
})

test("builder shell without sandbox screens env reads: literal, case, concat, symlink", async () => {
  writeFileSync(join(project, ".env"), "synthetic-secret\n")
  writeFileSync(join(project, ".env.example"), "example\n")
  const link = join(project, "slink")
  try { symlinkSync(".env", link) } catch { /* already exists */ }
  const blocked = [
    "cat .env",
    "cat .ENV",
    "cat slink",
    "cat ./slink",
    `python3 -c 'print(open("."+"env").read())'`,
    `python3 -c 'open(".env").read()'`,
    "eval 'cat .env'",
    "echo $(cat .env)",
    "echo `cat slink`",
    "grep synthetic slink",
    "echo see >> .env",
    "cat < .env",
  ]
  const allowed = [
    "cat source",
    "cat .env.example",
    "echo ordinary work",
    "git commit -m \"ignore .env file\"",
    "git commit -m .env",
    "grep -rln \"pattern\" bench",
    "python3 -c \"print('hello')\"",
    "set -e\ncat <<'EOF'\nMention .env.local without opening it\nEOF\ncat .env.example",
    'printf ok > made && python3 -c "assert open(\'made\').read() == \'ok\'"',
  ]
  for (const agent of ["builder"]) {
    for (const command of blocked) {
      assert.equal(await permission(agent, "shell", [command]), "deny", `${agent}: ${command}`)
      await assert.rejects(before(agent, "bash", { command }), /secret env files/, `${agent}: ${command}`)
    }
    for (const command of allowed) {
      assert.notEqual(await permission(agent, "shell", [command]), "deny", `${agent}: ${command}`)
    }
  }
  await before("builder", "bash", { command: "echo ordinary work" })
})

test("member tool gate permits native search and read but rejects context tools and malformed shell", async () => {
  for (const agent of ["builder"]) {
    await before(agent, "grep", { pattern: "needle", path: "." })
    await before(agent, "glob", { pattern: "**/*.ts" })
    await before(agent, "read", { path: "file", offset: 1, limit: 20 })
    await assert.rejects(before(agent, "context-mode_ctx_execute", {}), /read.*offset.*limit.*grep.*glob.*shell/i)
    await assert.rejects(before(agent, "ctx_search", {}), /read.*offset.*limit.*grep.*glob.*shell/i)
    await assert.rejects(before(agent, "shell", { path: "file" }), /shell.*command/i)
  }
})

test("member tool denials are logged without argument values even without tracing", async () => {
  const previous = process.env.OPENCODE_ROLES_TRACE
  const oldHome = process.env.HOME
  const home = join(temp, "deny-home")
  mkdirSync(join(home, ".config", "opencode"), { recursive: true })
  try {
    delete process.env.OPENCODE_ROLES_TRACE
    process.env.HOME = home
    await assert.rejects(before("builder", "context-mode_ctx_execute", { code: "secret-value" }, "deny-session"))
    await assert.rejects(before("builder", "shell", { path: "secret-path" }, "deny-session"))
    await assert.rejects(before("builder", "execute", { code: "secret-code" }, "deny-session"))
    const log = readFileSync(join(home, ".config", "opencode", "roles.log"), "utf8")
    assert.match(log, /deny tool=context-mode_ctx_execute agent=builder session=deny-session argsKeys=code/)
    assert.match(log, /deny tool=shell agent=builder session=deny-session argsKeys=path/)
    assert.match(log, /deny tool=execute agent=builder session=deny-session argsKeys=code/)
    assert.doesNotMatch(log, /secret-value|secret-path|secret-code/)
  } finally {
    process.env.HOME = oldHome
    if (previous === undefined) delete process.env.OPENCODE_ROLES_TRACE
    else process.env.OPENCODE_ROLES_TRACE = previous
  }
})

test("real prompt metadata selects tagged text and passes attachment-only input to a child", async () => {
  const history = []
  const file = { uri: "file:///fixture/image.png", mime: "image/png", mention: { start: 0, end: 1 } }
  for (const [text, files] of [["<actual human task>", []], ["", [file]]]) {
    const admitted = { sessionID: "human", prompt: { text, files }, metadata: {} }
    await events.get("prompt")(admitted)
    history.push({ role: "user", content: admitted.prompt.text, metadata: admitted.metadata })
    history.push({ role: "user", content: "<synthetic result without prompt admission>" })
    const context = { sessionID: "human", agent: "orchestrate", system: [], messages: [...history], tools: { bash: {}, subagent: {}, run: {} } }
    await events.get("context")(context)
    assert.deepEqual(Object.keys(context.tools), ["subagent"], "run is gone from the orchestrator tool list")
    await before("orchestrate", "subagent", { prompt: "check", agent: "builder" }, "human")
    run.reply = () => final("ok")
    const input = { prompt: "check", agent: "builder" }
    await subagent(input)
    assert.equal(input.prompt, "check", "caller input (UI card) is not rewritten")
    const sent = run.prompts.at(-1)
    assert.match(sent.text, /Orchestrator DIR:\ncheck/)
    if (text) {
      assert.match(sent.text, /<actual human task>/)
      assert.equal(sent.files, undefined)
    } else {
      assert.doesNotMatch(sent.text, /actual human task|roles-attachments/)
      assert.deepEqual(sent.files, [{ uri: file.uri, mime: file.mime }], "attachments go straight into the child prompt")
    }
  }
  await assert.rejects(before("orchestrate", "bash", { command: "true" }, "human"))
})

const PRIORITY = [
  "openai/gpt-6.1-terra",
  "opencode-go/muse-ember-1.1-free", "commandcode/meta/muse-ember-1.1:free",
  "opencode-go/beam-contributor", "commandcode/reflection/beam-contributor:free",
  "opencode-go/subq-savant-1.4-free", "commandcode/subquadratic/subq-savant-1.4:free",
  "opencode-go/muse-spark-1.3-contributor", "commandcode/meta/muse-spark-1.3-contributor",
]
test("one flat builder priority list, no tiers; a single builder agent on the list head; chat and reviewers are gone", () => {
  const table = JSON.parse(source.match(/const MODEL_TABLE = ([\s\S]*?)\n\/\/ MODEL_TABLE_END/)[1])
  assert.deepEqual(Object.keys(table), ["models"], "no chains / tiers in the table")
  assert.deepEqual(table.models.flatMap(model => model.routes.map(route => route.id)), PRIORITY)
  assert.deepEqual(table.models.map(model => model.id), PRIORITY)
  const agents = readdirSync(new URL("../agents/", import.meta.url)).sort()
  assert.deepEqual(agents, ["builder.md", "orchestrate.md", "probe.md"]) // c25 variant: the manual primary is `orchestrate`; `auto` is made by gate.ts
  assert.equal(readFileSync(new URL("../agents/builder.md", import.meta.url), "utf8").match(/^model: (.+)$/m)[1], PRIORITY[0])
  // openrouter removed as provider: absent from the model table.
  assert.doesNotMatch(JSON.stringify(table), /openrouter/i)
  assert.doesNotMatch(source, /CHAT_AGENT|chat_write|CHAT_DIR|isReviewerAgent|TIER_PIN/)
  assert.equal(tools.has("chat_write"), false)
})

// Live failover on pause/limit: fake sqlite + full ctx stub, else state is empty.
class FakeDB {
  static seen = []
  constructor() {
    this.cooldown = new Map()
    this.causes = new Map()
    this.last = new Map()
    this.launches = new Map()
    FakeDB.seen.push(this)
  }
  exec() {}
  close() {}
  transaction(fn) { return { immediate: () => fn() } }
  query(sql) {
    const q = sql.replace(/\s+/g, " ").trim()
    const db = this
    if (q.startsWith("PRAGMA table_info(model_launches)")) return { all: () => ["session", "parent", "model", "updated", "until", "generation", "replacement"].map(name => ({ name })) }
    if (q.startsWith("PRAGMA table_info(session_last)")) return { all: () => ["session", "model", "agent", "quota", "variant"].map(name => ({ name })) }
    if (q.startsWith("DELETE FROM model_launches WHERE until <=")) return { run: now => { for (const [k, v] of db.launches) if (v.until <= now) db.launches.delete(k) } }
    if (q.startsWith("INSERT INTO cooldown")) return { run: (model, until) => db.cooldown.set(model, Math.max(db.cooldown.get(model) ?? 0, until)) }
    if (q.startsWith("SELECT model, agent, quota, variant FROM session_last")) return { get: s => db.last.get(s) ?? null }
    if (q.startsWith("INSERT INTO session_last")) return { run: (s, m, a, qq, v) => db.last.set(s, { model: m, agent: a, quota: qq, variant: v }) }
    if (q.startsWith("SELECT model, replacement, generation FROM model_launches")) return {
      get: (s, p, now) => {
        const r = db.launches.get(s)
        return r && r.parent === p && r.replacement != null && r.until > now
          ? { model: r.model, replacement: r.replacement, generation: r.generation } : null
      },
    }
    if (q === "DELETE FROM model_launches WHERE session = ?") return { run: s => db.launches.delete(s) }
    if (q.startsWith("INSERT INTO model_launches")) return { run: (s, p, m, u, until, g, r) => db.launches.set(s, { parent: p, model: m, updated: u, until, generation: g, replacement: r }) }
    if (q.startsWith("UPDATE model_launches SET replacement")) return {
      run: (next, now, s, g) => {
        const r = db.launches.get(s)
        if (r && r.generation === g) { r.replacement = next; r.updated = now }
      },
    }
    if (q.startsWith("SELECT session, model, replacement FROM model_launches")) return {
      all: (p, limit) => [...db.launches.entries()]
        .filter(([, r]) => r.parent === p && r.replacement !== r.model)
        .sort((a, b) => b[1].updated - a[1].updated).slice(0, limit)
        .map(([session, r]) => ({ session, model: r.model, replacement: r.replacement })),
    }
    if (q === "DELETE FROM cooldown WHERE until <= ?") return { run: now => { for (const [k, v] of db.cooldown) if (v <= now) db.cooldown.delete(k) } }
    if (q.startsWith("SELECT c.model, c.until, p.cause FROM cooldown"))
      return { all: () => [...db.cooldown].map(([model, until]) => ({ model, until, cause: db.causes.get(model) ?? null })) }
    if (q.startsWith("INSERT INTO pause_cause")) return { run: (model, cause) => db.causes.set(model, cause) }
    if (q.startsWith("DELETE FROM pause_cause WHERE model = ?"))
      return { run: (k, _k, now) => { if (!((db.cooldown.get(k) ?? 0) > now)) db.causes.delete(k) } }
    if (q.startsWith("DELETE FROM pause_cause")) return { run: () => { for (const k of db.causes.keys()) if (!db.cooldown.has(k)) db.causes.delete(k) } }
    return { all: () => [], get: () => null, run: () => undefined }
  }
}

const pluginPath2 = join(temp, "roles-failover.ts")
writeFileSync(pluginPath2, source
  .replace('import { Plugin } from "@opencode/plugin"', "const Plugin = { define: value => value }")
  .replace('import { Database } from "bun:sqlite"', FakeDB.toString() + "\nconst Database = FakeDB;globalThis.__failoverDBs = FakeDB.seen"))
const failover = await import(pathToFileURL(pluginPath2))

const failoverEvents = new Map()
const failoverSessions = new Map()
const failoverTools = new Map()
const failoverCreated = []
const failoverReplies = new Map()
const switched = []
const failoverCatalog = [
  { providerID: "openai", id: "gpt-6.1-terra", enabled: true },
  { providerID: "commandcode", id: "deepseek/deepseek-v4.1-flash", enabled: true },
  { providerID: "commandcode", id: "meta/muse-spark-1.3-contributor", enabled: true },
  { providerID: "opencode-go", id: "muse-ember-1.1-free", enabled: true },
  { providerID: "opencode-go", id: "beam-contributor", enabled: true },
  { providerID: "opencode-go", id: "muse-spark-1.3-contributor", enabled: true },
  { providerID: "opencode", id: "subq-savant-1.4-free", enabled: true },
  { providerID: "opencode-go", id: "iceman-contributor-free", enabled: true },
]
const failoverPrompt = { run: async ({ sessionID }) => { failoverReplies.set(sessionID, final("ok")) } }
const failoverTrace = join(temp, "roles-failover.log")
const failoverAgents = []
const failoverStop = await failover.default.setup({
  location: { directory: project },
  model: { list: async () => ({ data: failoverCatalog }) },
  agent: { list: async () => ({ data: failoverAgents }) },
  event: { subscribe: () => (async function* () {})() },
  session: {
    hook: async (name, fn) => failoverEvents.set(name, fn),
    get: async ({ sessionID }) => failoverSessions.get(sessionID) ?? { agent: "orchestrate" },
    create: async input => {
      const child = { ...input, id: `fc${failoverCreated.length + 1}` }
      failoverCreated.push(child)
      failoverSessions.set(child.id, child)
      return child
    },
    prompt: async input => failoverPrompt.run(input),
    wait: async () => {},
    context: async ({ sessionID }) => failoverReplies.get(sessionID) ?? [],
    interrupt: async () => ({ interrupted: true }),
    switchModel: async ({ sessionID, model }) => {
      switched.push({ sessionID, id: model.id })
      const s = failoverSessions.get(sessionID)
      if (s) s.model = { providerID: model.providerID, id: model.id }
    },
    instructions: { entry: { put: async () => {}, remove: async () => {} } },
  },
  permission: { hook: async () => {} },
  tool: { hook: async (name, fn) => failoverEvents.set("tool:" + name, fn),
    transform: async fn => fn({ add: tool => failoverTools.set(tool.name, tool) }) },
})
process.on("exit", () => failoverStop())
const failoverDB = () => globalThis.__failoverDBs.at(-1)
const modelOf = id => ({ providerID: id.slice(0, id.indexOf("/")), id: id.slice(id.indexOf("/") + 1) })
const seedPause = (key, ms = 3600_000) => failoverDB().cooldown.set(key, Date.now() + ms)
const clearPauses = () => { failoverDB().cooldown.clear(); failoverDB().causes.clear() }
const withTrace = async fn => {
  const prev = process.env.OPENCODE_ROLES_TRACE
  process.env.OPENCODE_ROLES_TRACE = failoverTrace
  try {
    return await fn()
  } finally {
    if (prev === undefined) delete process.env.OPENCODE_ROLES_TRACE
    else process.env.OPENCODE_ROLES_TRACE = prev
  }
}
const readTrace = () => readFileSync(failoverTrace, "utf8")

test("failover: head on ChatGPT limit silently moves to the next model of the list; back on top when the pause is over", async () => {
  await withTrace(async () => {
    clearPauses()
    switched.length = 0
    failoverSessions.set("s1", { agent: "builder", model: modelOf("openai/gpt-6.1-terra") })
    await failoverEvents.get("prompt")({ sessionID: "s1", prompt: { text: "go" } })
    const retry = { sessionID: "s1", agent: "builder", model: modelOf("openai/gpt-6.1-terra"), error: { type: "provider.chatgpt-limit", message: "limit" }, decision: {} }
    await failoverEvents.get("retry")(retry)
    assert.equal(retry.decision.retry, true)
    // Out of limits → next usable from the top.
    assert.deepEqual(switched.at(-1), { sessionID: "s1", id: "muse-ember-1.1-free" })
    // Dialog continuing on a lower model of the list ≠ error.
    await failoverEvents.get("experimental.model.resolve")({ kind: "primary", sessionID: "s1", agent: "builder", model: modelOf("opencode-go/muse-ember-1.1-free") })
    // Pause over (timer probe) → next prompt takes the top of the list again.
    clearPauses()
    failoverSessions.set("s1", { agent: "builder", model: modelOf("opencode-go/muse-ember-1.1-free") })
    await failoverEvents.get("prompt")({ sessionID: "s1", prompt: { text: "next step" } })
    assert.deepEqual(switched.at(-1), { sessionID: "s1", id: "gpt-6.1-terra" })
  })
  assert.match(readTrace(), /model fallback session=s1 agent=builder from=openai\/gpt-6\.1-terra to=opencode-go\/muse-ember-1\.1-free\n/)
})

test("failover: limit pause runs to the next 4h UTC probe slot", async t => {
  await withTrace(async () => {
    const slot = 14_400_000
    let now = 180 * slot + 3_600_000
    t.mock.method(Date, "now", () => now)
    for (const [start, expected] of [
      [now, 181 * slot],
      [181 * slot - 30_000, 181 * slot + 30_000],
      [181 * slot, 182 * slot],
    ]) {
      now = start
      clearPauses()
      switched.length = 0
      failoverSessions.set("sU", { agent: "builder", model: modelOf("openai/gpt-6.1-terra") })
      await failoverEvents.get("prompt")({ sessionID: "sU", prompt: { text: "go" } })
      const retry = { sessionID: "sU", agent: "builder", model: modelOf("openai/gpt-6.1-terra"), error: { type: "provider.chatgpt-limit", message: "limit" }, decision: {} }
      await failoverEvents.get("retry")(retry)
      assert.equal(retry.decision.retry, true)
      assert.equal(failoverDB().cooldown.get("quota:chatgpt"), expected)
    }
    clearPauses()
  })
})

test("failover: expired ChatGPT sign-in pauses the head like a limit, session moves on", async () => {
  await withTrace(async () => {
    clearPauses()
    switched.length = 0
    failoverSessions.set("sA", { agent: "builder", model: modelOf("openai/gpt-6.1-terra") })
    await failoverEvents.get("prompt")({ sessionID: "sA", prompt: { text: "go" } })
    const retry = { sessionID: "sA", agent: "builder", model: modelOf("openai/gpt-6.1-terra"), error: { type: "provider.auth", message: "This ChatGPT sign-in has expired or was revoked. Connect again." }, decision: {} }
    await failoverEvents.get("retry")(retry)
    assert.equal(retry.decision.retry, true)
    assert.notEqual(switched.at(-1).id, "gpt-6.1-terra")
    clearPauses()
  })
})

test("failover: expired sign-in on a builder child (no retry hook call) → group paused to the probe slot, same prompt re-sent on the next model; all paused → explicit error", async () => {
  const expired = { type: "provider.auth", message: "This ChatGPT sign-in has expired or was revoked. Connect again." }
  const original = failoverPrompt.run
  const sent = []
  // Host behaviour: the prompt hook picks the model, then the run either dies on the sign-in (idle message
  // with the error, no assistant reply, retry hook never called) or answers.
  failoverPrompt.run = async ({ sessionID, text }) => {
    await failoverEvents.get("prompt")({ sessionID, prompt: { text } })
    const model = failoverSessions.get(sessionID).model
    sent.push({ sessionID, text, model: `${model.providerID}/${model.id}` })
    const log = failoverReplies.get(sessionID) ?? []
    failoverReplies.set(sessionID, [...log, { type: "user", text },
      ...(model.providerID === "openai" ? [{ type: "idle", error: expired }] : final("ST=done; RESULT=ok"))])
  }
  try {
    await withTrace(async () => {
      clearPauses()
      const subagent = input => failoverTools.get("subagent").execute(input, { sessionID: "hAuth", agent: "orchestrate" })
      const result = await subagent({ prompt: "DIR: do it" })
      assert.deepEqual(sent.map(item => item.model), ["openai/gpt-6.1-terra", "opencode-go/muse-ember-1.1-free"])
      assert.equal(sent[0].sessionID, sent[1].sessionID, "same child")
      assert.equal(sent[0].text, sent[1].text, "same prompt")
      assert.match(result.content[0].text, /^sessionID: fc\d+\nnote: sign-in expired: openai → paused until next probe\n/)
      assert.match(result.content[0].text, /RESULT=ok/)
      const slot = 14_400_000
      assert.equal(failoverDB().cooldown.get("quota:chatgpt") % slot, 0, "pause runs to the next probe slot")
      // The orchestrator's pause line names the cause.
      const event = { sessionID: "hAuth2", prompt: { text: "task" }, metadata: {} }
      await failoverEvents.get("prompt")(event)
      assert.match(event.prompt.text, /^task\n\nPauses: \(chatgpt, sign-in expired: openai\) until \d\d:\d\d → builder on opencode-go\/muse-ember-1\.1-free$/)
      // Everything else paused too → explicit error, no silent idle.
      clearPauses()
      for (const quota of ["opencode-go", "commandcode", "commandcode-free", "opencode-go-unlimited"]) seedPause(`quota:${quota}`)
      await assert.rejects(subagent({ prompt: "DIR: again" }),
        /sign-in expired: openai → paused until next probe\. No free model for builder: openai\/gpt-6\.1-terra: paused \(chatgpt, sign-in expired: openai\)/)
      clearPauses()
    })
    assert.match(readTrace(), /model auth-pause session=fc\d+ agent=builder from=openai\/gpt-6\.1-terra cause="sign-in expired: openai"\n/)
  } finally {
    failoverPrompt.run = original
  }
})

test("isolated rig without the ChatGPT sign-in: Terra is not in the catalog → skipped silently, no pause written, no error", async () => {
  await withTrace(async () => {
    clearPauses()
    switched.length = 0
    const terra = failoverCatalog.find(model => model.providerID === "openai")
    // Both shapes the host uses for a provider without credentials: listed but disabled, or not listed.
    for (const hide of [() => { terra.enabled = false }, () => { failoverCatalog.splice(failoverCatalog.indexOf(terra), 1) }]) {
      hide()
      try {
        // Child as the host creates it: agent file model = Terra.
        failoverSessions.set("sNoOpenai", { agent: "builder", parentID: "hNoOpenai", model: modelOf("openai/gpt-6.1-terra") })
        await failoverEvents.get("prompt")({ sessionID: "sNoOpenai", prompt: { text: "DIR: x" } })
        assert.deepEqual(switched.at(-1), { sessionID: "sNoOpenai", id: "muse-ember-1.1-free" }, "position 2 of the list")
        await failoverEvents.get("experimental.model.resolve")({ kind: "primary", sessionID: "sNoOpenai", agent: "builder", model: modelOf("opencode-go/muse-ember-1.1-free") })
        assert.equal(failoverDB().cooldown.size, 0, "no pause written")
        assert.equal(failoverDB().causes.size, 0)
        const event = { sessionID: "hNoOpenai2", prompt: { text: "task" }, metadata: {} }
        await failoverEvents.get("prompt")(event)
        assert.equal(event.prompt.text, "task", "no pause line for the orchestrator")
      } finally {
        terra.enabled = true
        if (!failoverCatalog.includes(terra)) failoverCatalog.unshift(terra)
      }
    }
  })
})

test("pick rule: every prompt takes the first usable from the top; a limit re-picks down the list; all paused = explicit error", async () => {
  await withTrace(async () => {
    // Head paused → the prompt starts on position 2.
    clearPauses()
    switched.length = 0
    seedPause("quota:chatgpt")
    failoverSessions.set("sB", { agent: "builder", model: modelOf("openai/gpt-6.1-terra") })
    await failoverEvents.get("prompt")({ sessionID: "sB", prompt: { text: "go" } })
    assert.deepEqual(switched.at(-1), { sessionID: "sB", id: "muse-ember-1.1-free" })
    // Its quota group runs out (Ember, Beam and Savant on opencode-go share it); this catalog has no
    // Command Code free models → next usable = paid Spark on opencode-go.
    const retry = { sessionID: "sB", agent: "builder", model: modelOf("opencode-go/muse-ember-1.1-free"), error: { status: 429, type: "http", message: "429" }, decision: {} }
    await failoverEvents.get("retry")(retry)
    assert.equal(retry.decision.retry, true)
    assert.deepEqual(switched.at(-1), { sessionID: "sB", id: "muse-spark-1.3-contributor" })
    // Spark on opencode-go out of its weekly limit → the last model of the list.
    const retryW = { sessionID: "sB", agent: "builder", model: modelOf("opencode-go/muse-spark-1.3-contributor"), error: { type: "provider.api", message: "OpenCode Go weekly usage limit reached. Switch to a free model" }, decision: {} }
    await failoverEvents.get("retry")(retryW)
    assert.equal(retryW.decision.retry, true)
    assert.deepEqual(switched.at(-1), { sessionID: "sB", id: "meta/muse-spark-1.3-contributor" })
    // The last one fails too → explicit error naming every model, no switch.
    switched.length = 0
    const retryL = { sessionID: "sB", agent: "builder", model: modelOf("commandcode/meta/muse-spark-1.3-contributor"), error: { status: 429, type: "http", message: "429" }, decision: {} }
    await assert.rejects(failoverEvents.get("retry")(retryL), error => {
      assert.match(error.message, /No free model for builder: openai\/gpt-6\.1-terra: paused \(chatgpt\) until \d\d:\d\d; /)
      assert.match(error.message, /All builder models paused or unavailable; nearest pause until \d\d:\d\d$/)
      assert.doesNotMatch(error.message, /alpha|beta|gamma|tier|Take /)
      return true
    })
    assert.deepEqual(switched, [])
    // Fresh prompt with everything paused → same explicit error, no switch.
    clearPauses()
    for (const quota of ["chatgpt", "opencode-go", "commandcode", "commandcode-free", "opencode-go-unlimited"]) seedPause(`quota:${quota}`)
    failoverSessions.set("sG", { agent: "builder", model: modelOf("opencode-go/muse-spark-1.3-contributor") })
    await assert.rejects(failoverEvents.get("prompt")({ sessionID: "sG", prompt: { text: "go" } }), /No free model for builder: .*All builder models paused or unavailable/)
    assert.deepEqual(switched, [])
    clearPauses()
  })
})

test("pause line for the orchestrator: flat, names the model the builder runs on, no tier advice", async () => {
  await withTrace(async () => {
    clearPauses()
    const line = async session => {
      const event = { sessionID: session, prompt: { text: "task" }, metadata: {} }
      await failoverEvents.get("prompt")(event)
      return event.prompt.text
    }
    seedPause("quota:chatgpt")
    assert.match(await line("hp1"), /^task\n\nPauses: \(chatgpt\) until \d\d:\d\d → builder on opencode-go\/muse-ember-1\.1-free$/)
    for (const quota of ["opencode-go", "commandcode", "commandcode-free", "opencode-go-unlimited"]) seedPause(`quota:${quota}`)
    const all = await line("hp2")
    assert.match(all, /→ no builder model available; nearest pause until \d\d:\d\d$/)
    assert.doesNotMatch(all, /alpha|beta|gamma|tier|take /i)
    clearPauses()
    assert.equal(await line("hp3"), "task", "no pauses → nothing appended")
  })
})

test("failover: provider rate-limit throttles one model, the next one of the list takes over", async () => {
  await withTrace(async () => {
    clearPauses()
    switched.length = 0
    seedPause("quota:chatgpt")
    failoverSessions.set("sRL", { agent: "builder", model: modelOf("opencode-go/muse-ember-1.1-free") })
    await failoverEvents.get("prompt")({ sessionID: "sRL", prompt: { text: "go" } })
    const before = Date.now()
    // Exact shape of the opencode-go child failure: no top-level status, 429/retry-after only in the body.
    const error = {
      type: "provider.rate-limit",
      message: "rate_limit_error: Rate limit exceeded",
      response: { body: '{"error":{"type":"rate_limit_error","message":"Rate limit exceeded"},"status":429}' },
    }
    const retry = { sessionID: "sRL", agent: "builder", model: modelOf("opencode-go/muse-ember-1.1-free"), error, decision: {} }
    await failoverEvents.get("retry")(retry)
    assert.equal(retry.decision.retry, true, "throttled model does not kill the child")
    // Beam is next in this catalog and its quota group is NOT paused by a per-model throttle.
    assert.deepEqual(switched.at(-1), { sessionID: "sRL", id: "beam-contributor" })
    const until = failoverDB().cooldown.get("opencode-go/muse-ember-1.1-free")
    assert.ok(until > before && until - before <= 61_000, `pause ${until - before}ms above 60s`)
    assert.ok(until - before >= 59_000, `pause ${until - before}ms below 60s floor`)
    assert.equal(failoverDB().cooldown.has("quota:opencode-go-unlimited"), false, "shared quota group stays open")

    // retry-after inside the body sets the pause (header value in seconds).
    switched.length = 0
    clearPauses()
    seedPause("quota:chatgpt")
    failoverSessions.set("sRA", { agent: "builder", model: modelOf("opencode-go/muse-ember-1.1-free") })
    await failoverEvents.get("prompt")({ sessionID: "sRA", prompt: { text: "go" } })
    const start = Date.now()
    const later = { sessionID: "sRA", agent: "builder", model: modelOf("opencode-go/muse-ember-1.1-free"),
      error: { ...error, response: { body: '{"status":429,"headers":{"retry-after":"7"}}' } }, decision: {} }
    await failoverEvents.get("retry")(later)
    assert.deepEqual(switched.at(-1), { sessionID: "sRA", id: "beam-contributor" })
    const short = failoverDB().cooldown.get("opencode-go/muse-ember-1.1-free")
    assert.ok(short - start >= 6_000 && short - start <= 8_000, `retry-after pause ${short - start}ms`)

    // A body that names the whole group widens the pause: the group is out, next usable below it.
    switched.length = 0
    clearPauses()
    seedPause("quota:chatgpt")
    failoverSessions.set("sRG", { agent: "builder", model: modelOf("opencode-go/muse-ember-1.1-free") })
    await failoverEvents.get("prompt")({ sessionID: "sRG", prompt: { text: "go" } })
    const grouped = { sessionID: "sRG", agent: "builder", model: modelOf("opencode-go/muse-ember-1.1-free"),
      error: { ...error, response: { body: '{"status":429,"scope":"quota_group"}' } }, decision: {} }
    await failoverEvents.get("retry")(grouped)
    assert.ok(failoverDB().cooldown.has("quota:opencode-go-unlimited"), "group marker pauses the group")
    assert.deepEqual(switched.at(-1), { sessionID: "sRG", id: "muse-spark-1.3-contributor" })
    clearPauses()
  })
})

test("failover: table change under live session → migrate to the first usable of the list", async () => {
  await withTrace(async () => {
    clearPauses()
    switched.length = 0
    failoverSessions.set("sM", { agent: "builder", model: modelOf("opencode-go/deepseek-v4.1-flash") })
    await failoverEvents.get("experimental.model.resolve")({ kind: "primary", sessionID: "sM", agent: "builder", model: modelOf("opencode-go/deepseek-v4.1-flash") })
    assert.deepEqual(switched, [{ sessionID: "sM", id: "gpt-6.1-terra" }])
    assert.equal(failoverDB().last.get("sM").model, "openai/gpt-6.1-terra")
  })
  assert.match(readTrace(), /model migrate session=sM agent=builder from=opencode-go\/deepseek-v4\.1-flash to=openai\/gpt-6\.1-terra\n/)
})

test("failover: paused model on a resumed request falls through to the next usable", async () => {
  await withTrace(async () => {
    clearPauses()
    switched.length = 0
    // Exact shape from models.sqlite: model-level pause only, no quota:opencode-go-unlimited row,
    // so beam stays usable.
    seedPause("quota:chatgpt")
    seedPause("opencode-go/muse-ember-1.1-free")
    failoverSessions.set("sH", { agent: "builder", model: modelOf("opencode-go/muse-ember-1.1-free") })
    await failoverEvents.get("experimental.model.resolve")({ kind: "primary", sessionID: "sH", agent: "builder", model: modelOf("opencode-go/muse-ember-1.1-free") })
    assert.deepEqual(switched, [{ sessionID: "sH", id: "beam-contributor" }], "beam is selected")
    assert.equal(failoverDB().last.get("sH").model, "opencode-go/beam-contributor")
    clearPauses()
  })
  assert.match(readTrace(), /model migrate session=sH agent=builder from=opencode-go\/muse-ember-1\.1-free to=opencode-go\/beam-contributor/)
})

test("Settings → Roles slots: config agents builder-1..N with a model replace the list order; no slot model = table order", async () => {
  await withTrace(async () => {
    clearPauses()
    switched.length = 0
    // Slot 2 before slot 10 (numeric order); a slot without a model and non-slot agents are skipped.
    failoverAgents.push(
      { id: "builder-10", model: { providerID: "openai", id: "gpt-6.1-terra" } },
      { id: "builder-2", model: { providerID: "opencode-go", id: "beam-contributor" } },
      { id: "builder-1" },
      { id: "general", model: { providerID: "opencode-go", id: "muse-ember-1.1-free" } },
    )
    try {
      failoverSessions.set("sS", { agent: "builder", model: modelOf("openai/gpt-6.1-terra") })
      await failoverEvents.get("prompt")({ sessionID: "sS", prompt: { text: "go" } })
      assert.deepEqual(switched.at(-1), { sessionID: "sS", id: "beam-contributor" }, "slot order wins over the table")
      // Beam throttled → next slot; a table model that is in no slot is never picked.
      seedPause("opencode-go/beam-contributor")
      await failoverEvents.get("prompt")({ sessionID: "sS", prompt: { text: "go" } })
      assert.deepEqual(switched.at(-1), { sessionID: "sS", id: "gpt-6.1-terra" })
      seedPause("quota:chatgpt")
      await assert.rejects(failoverEvents.get("prompt")({ sessionID: "sS", prompt: { text: "go" } }),
        /No free model for builder: opencode-go\/beam-contributor: paused until \d\d:\d\d; openai\/gpt-6\.1-terra: paused \(chatgpt\) until \d\d:\d\d\. /)
      // A slot name used as an agent = the single builder.
      const call = { agent: "orchestrate", tool: "subagent", input: { agent: "builder-2", prompt: "x" }, sessionID: "h2" }
      await failoverEvents.get("tool:execute.before")(call)
      assert.equal(call.input.agent, "builder")
    } finally {
      failoverAgents.length = 0
      clearPauses()
    }
    // Slots gone → table order again.
    failoverSessions.set("sS", { agent: "builder", model: modelOf("opencode-go/beam-contributor") })
    await failoverEvents.get("prompt")({ sessionID: "sS", prompt: { text: "go" } })
    assert.deepEqual(switched.at(-1), { sessionID: "sS", id: "gpt-6.1-terra" })
  })
})

test("slot guard: slot + holder rows never reach a model's agent list, holders are refused, a slot call from build runs builder, unknown slot model pauses its provider", async () => {
  const hostList = "Run agent, wait for its report.\n\nAvailable subagents:\n- builder: Builder\n- builder-1: Builder slot 1\n- builder-12: Slot\n  second line\n" +
    "- explore: Fast agent\n- gate-classifier: holder\n- general: General-purpose agent\n- orchestrator-model: holder"
  const context = async (agent, description, system) => {
    const event = { sessionID: `ctx-${agent}`, agent, system: [{ type: "text", text: system }], messages: [],
      tools: { subagent: { description, input: {} }, read: { description: "Read a file", input: {} } } }
    failoverSessions.set(event.sessionID, { agent })
    await failoverEvents.get("context")(event)
    return event
  }
  for (const agent of ["build", "plan", "orchestrate", "general"]) {
    const event = await context(agent, hostList, "Agents:\n- builder-2: Slot\n- general: ok\n")
    assert.equal(event.tools.subagent.description,
      "Run agent, wait for its report.\n\nAvailable subagents:\n- builder: Builder\n- explore: Fast agent\n- general: General-purpose agent", agent)
    assert.match(event.system[0].text, /^Agents:\n- general: ok\n/, `${agent}: system agent list`)
    assert.doesNotMatch(JSON.stringify([event.tools, event.system]), /builder-\d|gate-classifier|orchestrator-model/, agent)
  }
  // No slots / holders configured → the host text passes through byte for byte.
  const plain = "Run agent, wait for its report.\n\nAvailable subagents:\n- builder: Builder; see builder-1 docs\n- explore: Fast agent\n- general: General-purpose agent"
  for (const agent of ["build", "plan"]) {
    const event = await context(agent, plain, "System text - builder: x\n")
    assert.equal(event.tools.subagent.description, plain)
    assert.equal(event.tools.read.description, "Read a file")
    assert.equal(event.system[0].text, "System text - builder: x\n")
  }
  await withTrace(async () => {
    clearPauses()
    const subagent = (input, agent) => failoverTools.get("subagent").execute(input, { sessionID: `hG-${agent}`, agent })
    for (const caller of ["build", "plan", "orchestrate"]) {
      failoverSessions.set(`hG-${caller}`, { agent: caller })
      for (const holder of ["gate-classifier", "orchestrator-model"]) {
        const created = failoverCreated.length
        await assert.rejects(subagent({ prompt: "x", agent: holder }, caller),
          new RegExp(`^Error: subagent: ${holder} is a settings row \\(model holder\\), not an agent; use builder$`))
        assert.equal(failoverCreated.length, created, "no child session for a holder")
      }
      // A slot named as agent (build / plan via the same `subagent` tool) = the single builder with the list pick.
      await subagent({ prompt: "x", agent: "builder-1" }, caller)
      assert.equal(failoverCreated.at(-1).agent, "builder", caller)
    }
    // Slot model outside MODEL_TABLE: a limit pauses the provider, so the next slot of that provider is skipped too.
    failoverCatalog.push({ providerID: "mock", id: "m1", enabled: true }, { providerID: "mock", id: "m2", enabled: true })
    failoverAgents.push(
      { id: "builder-1", model: { providerID: "mock", id: "m1" } },
      { id: "builder-2", model: { providerID: "mock", id: "m2" } },
      { id: "builder-3", model: { providerID: "opencode-go", id: "beam-contributor" } },
    )
    try {
      switched.length = 0
      failoverSessions.set("sQ", { agent: "builder", model: modelOf("openai/gpt-6.1-terra") })
      await failoverEvents.get("prompt")({ sessionID: "sQ", prompt: { text: "go" } })
      assert.deepEqual(switched.at(-1), { sessionID: "sQ", id: "m1" })
      const retry = { sessionID: "sQ", agent: "builder", model: modelOf("mock/m1"), error: { status: 429, type: "http", message: "429" }, decision: {} }
      await failoverEvents.get("retry")(retry)
      assert.ok(failoverDB().cooldown.has("quota:mock"), "provider-wide pause")
      assert.equal(failoverDB().cooldown.has("mock/m1"), false)
      assert.deepEqual(switched.at(-1), { sessionID: "sQ", id: "beam-contributor" }, "m2 of the same provider is skipped")
    } finally {
      failoverAgents.length = 0
      failoverCatalog.length -= 2
      clearPauses()
    }
  })
})

test("measurement pin = pauses only: the runner's env switch is ignored, the list is walked as usual", async () => {
  await withTrace(async () => {
    clearPauses()
    switched.length = 0
    seedPause("quota:chatgpt")
    process.env.OPENCODE_ROLES_TIER_PIN = "beta"
    try {
      await failoverTools.get("subagent").execute({ prompt: "x" }, { sessionID: "h0", agent: "orchestrate" })
      assert.equal(failoverCreated.at(-1).agent, "builder")
      // A removed tier name from an older session = the same builder, never an error.
      const legacy = { agent: "orchestrate", tool: "subagent", input: { agent: "builder-alpha", prompt: "x" }, sessionID: "h1" }
      await failoverEvents.get("tool:execute.before")(legacy)
      assert.equal(legacy.input.agent, "builder")
      failoverSessions.set("sP", { agent: "builder", model: modelOf("openai/gpt-6.1-terra") })
      await failoverEvents.get("prompt")({ sessionID: "sP", prompt: { text: "go" } })
      assert.deepEqual(switched.at(-1), { sessionID: "sP", id: "muse-ember-1.1-free" }, "paused head → position 2, as the runner's beta pin expects")
    } finally {
      delete process.env.OPENCODE_ROLES_TIER_PIN
    }
    clearPauses()
  })
})

test("secrets: executor shell starts without secrets in env (printenv, script, substitution)", async () => {
  const configDir = mkdtempSync(join(realpathSync(tmpdir()), "roles-cfg-"))
  writeFileSync(join(configDir, "opencode.json"), JSON.stringify({
    providers: { probe: { settings: { apiKey: "{env:RB_TEST_KEY}", other: "plain" } } },
    mcp: { servers: { probe: { headers: { "X-Key": "rb-inline-secret-987654321" } } } },
  }))
  const prevConfig = process.env.OPENCODE_CONFIG_DIR
  process.env.OPENCODE_CONFIG_DIR = configDir
  process.env.RB_TEST_KEY = "rb-env-secret-123456789"
  process.env.RB_TEST_DECOY = "xx-rb-inline-secret-987654321-yy"
  const keep = process.env.RB_TEST_PLAIN
  process.env.RB_TEST_PLAIN = "not-a-secret"
  try {
    const out = await shell("builder", "printenv | sort")
    assert.equal(out.status, 0, out.stderr)
    for (const secret of ["rb-env-secret-123456789", "rb-inline-secret-987654321"]) {
      assert.doesNotMatch(out.stdout, new RegExp(secret.replaceAll("-", "\\-")), "printenv leaks")
    }
    assert.match(out.stdout, /RB_TEST_PLAIN=not-a-secret/)
    // Script file can't get secrets from env either.
    writeFileSync(join(project, "steal.sh"), "echo key=$RB_TEST_KEY\necho decoy=$RB_TEST_DECOY\nprintenv | grep -c RB_TEST_KEY || true\n")
    const stolen = await shell("builder", "bash steal.sh")
    assert.equal(stolen.status, 0, stolen.stderr)
    assert.doesNotMatch(stolen.stdout, /rb-env-secret-123456789|rb-inline-secret-987654321/)
    assert.match(stolen.stdout, /^key=$/m)
    // Direct read of secret file still closed by the screen.
    writeFileSync(join(project, "probe.env"), "rb-env-secret-123456789\n")
    await assert.rejects(before("builder", "bash", { command: "cat probe.env" }), /secret env files/)
  } finally {
    if (prevConfig === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = prevConfig
    delete process.env.RB_TEST_KEY
    delete process.env.RB_TEST_DECOY
    if (keep === undefined) delete process.env.RB_TEST_PLAIN
    else process.env.RB_TEST_PLAIN = keep
    rmSync(configDir, { recursive: true, force: true })
  }
})

test("secrets: read denies opencode.json and auth.json by realpath, example file — no", async () => {
  writeFileSync(join(project, "opencode.json"), '{"providers":{}}')
  writeFileSync(join(project, "auth.json"), '{"token":"x"}')
  writeFileSync(join(project, "notes.env.example"), "EMPTY=\n")
  symlinkSync(join(project, "opencode.json"), join(project, "alias.json"))
  for (const agent of ["builder"]) {
    assert.equal(await permission(agent, "read", [join(project, "opencode.json")]), "deny", `${agent}: opencode.json`)
    assert.equal(await permission(agent, "read", [join(project, "alias.json")]), "deny", `${agent}: symlink to opencode.json denied too`)
    assert.notEqual(await permission(agent, "read", [join(project, "notes.env.example")]), "deny", `${agent}: example is readable`)
    assert.equal(await permission(agent, "read", [join(project, "auth.json")]), "deny", `${agent}: auth.json`)
    await assert.rejects(before(agent, "bash", { command: `cat ${join(project, "opencode.json")}` }), /secret env files/, `${agent}: shell cat opencode.json`)
  }
})

test("secrets: herestring <<< doesn't swallow following lines of the screen", async () => {
  writeFileSync(join(project, "probe2.env"), "secret\n")
  // `cat <<< x` + secret read on next line: 2nd line used to be
  // treated as heredoc body and went unchecked.
  await assert.rejects(before("builder", "bash", { command: `cat <<< "x"\ncat ${join(project, "probe2.env")}` }), /secret env files/)
  const ok = await shell("builder", 'cat <<< "hello"\necho tail')
  assert.equal(ok.status, 0, ok.stderr)
})

test("orchestrator writes only to scratch", async () => {
  for (const action of ["edit", "write", "patch", "apply_patch", "multiedit"]) {
    assert.equal(await permission("orchestrate", action, ["source"]), "deny", `orchestrator ${action} outside scratch`)
    assert.equal(await permission("orchestrate", action, ["scratchpad/plan.md"]), undefined, `orchestrator ${action} in scratch`)
  }
})

test("orchestrator reads only project loop state, without write access", async () => {
  mkdirSync(join(project, "loop"), { recursive: true })
  mkdirSync(join(project, "src"), { recursive: true })
  writeFileSync(join(project, "src", "secret.ts"), "source")
  symlinkSync(join(project, "src", "secret.ts"), join(project, "loop", "outside.ts"))
  for (const path of ["loop/PROJECT.md", "loop/cycles/05.md", join(project, "loop/cycles/05.md")])
    assert.notEqual(await permission("orchestrate", "read", [path]), "deny", path)
  for (const path of ["src/file.ts", "../loop/PROJECT.md", "loop/../src/file.ts"])
    assert.equal(await permission("orchestrate", "read", [path]), "deny", path)
  assert.equal(await permission("orchestrate", "read", ["loop/outside.ts"]), "deny")
  for (const action of ["edit", "write", "patch", "apply_patch", "multiedit"])
    assert.equal(await permission("orchestrate", action, ["loop/PROJECT.md"]), "deny", action)
})

test("screen doesn't deny everything when dataRoot is unreachable (run sandbox EPERM)", async () => {
  // Beta measurement regression: stat ~/.local/state/opencode/runner-data under sandbox
  // is denied; shared catch turned that into deny for EVERYTHING. Now only dataRoot
  // clauses are skipped; file's own checks still work.
  const jail = join(temp, "nohome")
  mkdirSync(jail, { recursive: true })
  writeFileSync(join(project, "plain.txt"), "hello\n")
  writeFileSync(join(project, "locked.env"), "SECRET=1\n")
  const prevHome = process.env.HOME
  process.env.HOME = join(jail, "ghost")
  const { chmodSync } = await import("node:fs")
  chmodSync(jail, 0o000)
  try {
    assert.equal(await permission("builder", "read", ["plain.txt"]), "allow", "plain read works")
    assert.equal(await permission("builder", "read", [join(project, "locked.env")]), "deny", "own .env denied")
    assert.equal(await permission("builder", "read", [join(project, "opencode.json")]), "deny", "opencode.json denied")
    assert.equal(await permission("builder", "shell", ["echo builder-alive"]), "allow", "shell without paths works")
  } finally {
    chmodSync(jail, 0o700)
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
  }
})

test("builder execute: only the report tab call passes", async () => {
  await before("builder", "execute", { code: 'await tools.browser.tabs.open({path:"/tmp/x/scratchpad/reports/a.md"})' })
  await assert.rejects(before("builder", "execute", { code: 'await fetch("https://example.com")' }), /one call only/)
  await assert.rejects(before("builder", "execute", { code: 'await tools.browser.tabs.open({path:"a.md"}); await fetch("x")' }), /one call only/)
})

test("subagent override: registered under the built-in name, short, run is gone", async () => {
  assert.deepEqual(registered.filter(name => name === "subagent"), ["subagent"], "one registration, name = built-in")
  assert.equal(tools.has("run"), false, "run no longer exists")
  assert.doesNotMatch(source, /name: "run"|event\.tool === "run"/)
  const tool = tools.get("subagent")
  assert.ok(tool.description.length <= 32 && !tool.description.includes("\n"), "description = one short line, paid on every turn")
  for (const [name, property] of Object.entries(tool.input.properties))
    assert.deepEqual(property, { type: "string" }, `${name}: no description in the schema`)
  assert.deepEqual(Object.keys(tool.input.properties), ["prompt", "agent", "description", "sessionID"], "built-in field names → same UI card")
  assert.deepEqual(tool.input.required, ["prompt"])
  assert.ok(JSON.stringify(tool.input).length < 220, "schema is paid on every turn")
  assert.deepEqual(tool.options, { permission: "subagent", codemode: false }, "built-in options kept, direct call forced")
  const view = { sessionID: "human", agent: "orchestrate", system: [], messages: [], tools: { run: {}, subagent: {}, subagent_log: {}, question: {}, read: {}, write: {}, bash: {} } }
  await events.get("context")(view)
  assert.deepEqual(Object.keys(view.tools), ["subagent", "subagent_log", "question", "read", "write"])
})

test("subagent_log returns bounded child steps and final text without a model call", async () => {
  mkdirSync(join(project, "loop"), { recursive: true })
  const ownedChild = { id: "owned-child", parentID: "child" }
  run.created.push(ownedChild)
  run.messages.set("owned-child", [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "owned result" }] }])
  run.messages.set("child", [
    { type: "assistant", finish: "stop", time: { created: Date.now() - 12000 }, content: [
      { type: "tool", tool: "read", state: { input: { filePath: "a.md" }, output: "contents" } },
    ] },
    { type: "assistant", finish: "stop", content: [{ type: "text", text: "final answer" }] },
  ])
  feed.emit({ type: "session.status", data: { sessionID: "child", status: { type: "busy" } } })
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve))
  const workerDir = join(project, "loop", ".workers")
  const leases = readdirSync(workerDir).filter(name => name.endsWith(".json"))
  assert.equal(leases.length, 1)
  assert.equal(JSON.parse(readFileSync(join(workerDir, leases[0]), "utf8")).count, 1)
  const result = await tools.get("subagent_log").execute({ sessionID: "child" }, { sessionID: "human", agent: "orchestrate" })
  const data = JSON.parse(result.content[0].text)
  assert.equal(data.state, "running", "live session status wins over a stale completed message")
  assert.equal(data.steps[0].tool, "read")
  assert.equal(data.steps[0].args.length <= 200, true)
  assert.equal(data.steps[0].result, "contents")
  assert.equal(data.steps[0].error, "")
  assert.equal(data.finalText, "final answer")
  const builderResult = await tools.get("subagent_log").execute({ sessionID: "owned-child" }, { sessionID: "child", agent: "builder" })
  assert.equal(JSON.parse(builderResult.content[0].text).finalText, "owned result")
  const builderView = { sessionID: "child", agent: "builder", system: [], messages: [], tools: { subagent_log: {}, read: {} } }
  await events.get("context")(builderView)
  assert.ok(builderView.tools.subagent_log, "builders retain their own-child log tool")
  await assert.rejects(tools.get("subagent_log").execute({ sessionID: "unrelated" }, { sessionID: "human", agent: "orchestrate" }), /not a child session/)
})

test("subagent_log does not expose a previous round as current completion", async () => {
  run.messages.set("child", [
    { type: "user", content: [{ type: "text", text: "first" }] },
    { type: "assistant", finish: "stop", content: [{ type: "text", text: "old report" }] },
    { type: "user", content: [{ type: "text", text: "next task" }] },
    { type: "assistant", content: [{ type: "text", text: "working" }] },
  ])
  feed.emit({ type: "session.status", data: { sessionID: "child", status: { type: "idle" } } })
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(readdirSync(join(project, "loop", ".workers")).filter(name => name.endsWith(".json")).length, 0)
  const log = async () => JSON.parse((await tools.get("subagent_log").execute(
    { sessionID: "child" }, { sessionID: "human", agent: "orchestrate" })).content[0].text)
  assert.equal((await log()).state, "running")
  assert.equal((await log()).finalText, "")
  run.messages.get("child").push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "new report" }] })
  assert.equal((await log()).state, "idle")
  assert.equal((await log()).finalText, "new report")
  run.messages.get("child").push({ type: "assistant", finish: "stop", content: [
    { type: "tool", tool: "shell", state: { status: "running" } },
  ] })
  assert.equal((await log()).state, "running")
})

test("subagent: blocking builder call creates a child, injects the task, returns report + metadata, continues by sessionID", async () => {
  const admitted = { sessionID: "human", prompt: { text: "<run human task>", files: [] }, metadata: {} }
  await events.get("prompt")(admitted)
  const context = { sessionID: "human", agent: "orchestrate", system: [], tools: { subagent: {} },
    messages: [{ role: "user", content: admitted.prompt.text, metadata: admitted.metadata }] }
  await events.get("context")(context)
  await assert.rejects(subagent({ prompt: " " }), /prompt required/)
  await assert.rejects(subagent({ prompt: "x", agent: "builder" }, { sessionID: "child", agent: "builder" }), /closed for this role/, "builder may not delegate")
  {
    // Preserve the deployed builder-only boundary on first calls too.
    await assert.rejects(before("orchestrate", "subagent", { agent: "custom", prompt: "x" }, "human"), /orchestrator delegates only to builder/)
    await assert.rejects(before("orchestrate", "subagent", { agent: "general", prompt: "x" }, "human"), /orchestrator delegates only to builder/)
    await before("orchestrate", "subagent", { agent: "builder", prompt: "x" }, "human")
    run.reply = () => [{ type: "assistant", error: { message: "quota" }, content: [] }]
    await assert.rejects(subagent({ prompt: "x" }), /child failed: quota/)
    // First wait returns mid-run (tool-calls step): the tool must keep waiting for the final message.
    run.waits = 0
    run.reply = n => n === 0
      ? [{ type: "assistant", finish: "tool-calls", content: [{ type: "text", text: "progress" }] }]
      : [{ type: "assistant", finish: "stop", content: [{ type: "reasoning", text: "hidden" }, { type: "text", text: "ST=done; RESULT=42" }] }]
    const progress = []
    const first = await subagent({ prompt: "DIR: do it", description: "incident" },
      { sessionID: "human", agent: "orchestrate", progress: async update => { progress.push({ ...update, prompts: run.prompts.length }) } })
    const child = run.created.at(-1)
    assert.equal(child.parentID, "human")
    assert.equal(child.agent, "builder", "no agent → builder")
    assert.equal(child.title, "incident", "child title = description")
    assert.equal(run.prompts.at(-1).sessionID, child.id)
    assert.match(run.prompts.at(-1).text, /^Human task \(verbatim\):\n\n<run human task>[\s\S]*Orchestrator DIR:\nDIR: do it[\s\S]*ST=<done\|partial\|blocked>/)
    const rule = run.prompts.at(-1).text
    // n-slim report rule: full verbatim ERR/evidence in DOC, inline RESULT ≤120 chars,
    // ERR inline only if it affects the result (see slim.test.mjs for the slimming itself).
    for (const required of [/≤120 chars/, /DOC file/, /verbatim ERR/, /denials/, /failed commands/i, /test failures/i, /timeouts/i, /retries/i, /model faults/i, /×N/, /`ERR=` inline only if it affects the result/, /short excerpt ≤80 chars/, /no prose/i])
      assert.match(rule, required)
    assert.deepEqual(first.metadata, { sessionID: child.id, status: "completed" }, "result metadata links the card to the child")
    assert.equal(first.content.length, 1)
    assert.equal(first.content[0].type, "text")
    assert.match(first.content[0].text, new RegExp(`^sessionID: ${child.id}\\n`))
    assert.match(first.content[0].text, /ST=done; RESULT=42$/)
    assert.doesNotMatch(first.content[0].text, /progress|hidden/)
    assert.equal(progress.length, 1)
    assert.deepEqual({ sessionID: progress[0].sessionID, status: progress[0].status }, { sessionID: child.id, status: "running" })
    assert.ok(progress[0].prompts < run.prompts.length, "child sessionID is published before the child is prompted")

    // After the report: the builder-only boundary remains in force.
    await assert.rejects(before("orchestrate", "subagent", { agent: "general", prompt: "x" }, "human"), /orchestrator delegates only to builder/)
    for (const agent of ["builder"]) {
      run.reply = () => final(`report of ${agent}`)
      await before("orchestrate", "subagent", { agent, prompt: "x" }, "human")
      const later = await subagent({ agent, prompt: "x" })
      const made = run.created.at(-1)
      assert.equal(made.agent, agent, `${agent} dispatch`)
      assert.equal(made.parentID, "human")
      assert.equal(made.title, "Run human task", "no description → title derived from the human task")
      assert.equal(later.metadata.sessionID, made.id)
      assert.match(later.content[0].text, new RegExp(`report of ${agent}$`))
      if (agent === "general") assert.equal(run.prompts.at(-1).text, "x", "no task injection for agents outside the roles")
      else assert.match(run.prompts.at(-1).text, /<run human task>/, "task injection unchanged")
    }
    run.reply = () => final("ST=done; RESULT=43")
    const created = run.created.length
    const prompts = run.prompts.length
    const second = await subagent({ prompt: "refute", sessionID: child.id })
    assert.equal(run.created.length, created, "second round reuses the child")
    assert.equal(run.prompts.length, prompts + 1, "one prompt per call")
    assert.equal(run.prompts.at(-1).sessionID, child.id)
    assert.equal(run.prompts.at(-1).text, "refute", "no re-injection on continuation")
    assert.equal(second.metadata.sessionID, child.id)
    assert.match(second.content[0].text, /RESULT=43$/)
    assert.doesNotMatch(second.content[0].text, /RESULT=42/)

    await assert.rejects(subagent({ prompt: "x", sessionID: "child" }, { sessionID: "other", agent: "orchestrate" }), /not a child session/)
    run.reply = () => [{ type: "assistant", error: { message: "quota" }, content: [] }]
    await assert.rejects(subagent({ prompt: "x" }), /child failed: quota/)
  }
  run.reply = () => final("ok")
  await subagent({ prompt: "x" })
  assert.equal(run.created.at(-1).agent, "builder", "no agent → the single builder")
  for (const legacy of ["builder-alpha", "builder-beta", "builder-gamma"]) {
    await subagent({ prompt: "x", agent: legacy })
    assert.equal(run.created.at(-1).agent, "builder", `${legacy}: removed tier name → the single builder`)
    assert.match(run.prompts.at(-1).text, /<run human task>/, "task injected as for any builder call")
  }
  // A caller outside the roles: plain blocking pass-through, no injection.
  await subagent({ prompt: "plain", agent: "explore" }, { sessionID: "free", agent: "general" })
  assert.equal(run.created.at(-1).agent, "explore")
  assert.equal(run.created.at(-1).parentID, "free")
  assert.equal(run.prompts.at(-1).text, "plain")
})

test("subagent: orchestrator delegates only to builder, including continuations", async () => {
  await ranRun()
  const builder = run.created.at(-1)
  run.reply = () => final("reviewed")
  await assert.rejects(subagent({ agent: "custom", prompt: "x" }), /orchestrator delegates only to builder/)
  const review = await subagent({ agent: "custom", prompt: "x" }, { sessionID: "human", agent: "general" })
  await events.get("prompt")({ sessionID: "human", prompt: { text: "next", files: [] }, metadata: {} })
  await assert.rejects(before("orchestrate", "subagent", { agent: "custom", prompt: "x" }, "human"), /orchestrator delegates only to builder/)
  await assert.rejects(subagent({ agent: "custom", prompt: "x" }), /orchestrator delegates only to builder/)
  await assert.rejects(subagent({ sessionID: review.metadata.sessionID, prompt: "x" }), /orchestrator delegates only to builder/)
  run.reply = () => final("again")
  await subagent({ sessionID: builder.id, prompt: "more" })
  await before("orchestrate", "subagent", { agent: "builder", prompt: "x" }, "human")
})

test("subagent: calls of one step run concurrently, abort interrupts only its own child", async () => {
  await ranRun()
  const tick = async done => { for (let i = 0; i < 200 && !done(); i++) await new Promise(resolve => setImmediate(resolve)) }
  run.waiting.length = 0
  run.hold = new Promise(resolve => { run.release = resolve })
  run.reply = () => final("parallel")
  const before = run.created.length
  const calls = ["builder", "builder", "builder"].map(agent => subagent({ agent, prompt: "x" }))
  await tick(() => run.waiting.length === 3)
  const children = run.created.slice(before).map(child => child.id)
  assert.deepEqual(run.waiting, children, "all three children are waited on at once: no global lock")
  run.release()
  const results = await Promise.all(calls)
  assert.deepEqual(results.map(result => result.metadata.sessionID), children)

  run.waiting.length = 0
  run.interrupted.length = 0
  run.hold = new Promise(resolve => { run.release = resolve })
  const controller = new AbortController()
  const stopped = subagent({ agent: "builder", prompt: "x" }, { sessionID: "human", agent: "orchestrate", signal: controller.signal })
  const kept = subagent({ agent: "builder", prompt: "x" })
  await tick(() => run.waiting.length === 2)
  const [first] = run.created.slice(-2)
  controller.abort()
  await assert.rejects(stopped, /interrupted/)
  assert.deepEqual(run.interrupted, [first.id], "only the aborted call's child is interrupted")
  assert.equal((await kept).metadata.status, "completed")
  run.hold = run.release = undefined
})

test("subagent input fill: orchestrator sends prompt only, hook writes agent + derived description", async () => {
  const task = async text => {
    const admitted = { sessionID: "human", prompt: { text, files: [] }, metadata: {} }
    await events.get("prompt")(admitted)
    await events.get("context")({ sessionID: "human", agent: "orchestrate", system: [], tools: { subagent: {} },
      messages: [{ role: "user", content: text, metadata: admitted.metadata }] })
  }
  const title = async text => {
    await task(text)
    return (await before("orchestrate", "subagent", { prompt: "DIR: x" }, "human")).description
  }
  // Title derivation: first 3 words, punctuation stripped, ≤28 chars, capital first letter, fallback "Task".
  assert.equal(await title("night schedule: fix the overlap, please!"), "Night schedule fix")
  assert.equal(await title("  «почини» расписание — ночное, срочно"), "Почини расписание ночное")
  assert.equal(await title("fix `bench/run.py` (it's broken)"), "Fix benchrunpy its")
  assert.equal(await title("internationalization standardization everything"), "Internationalization")
  assert.equal(await title("a".repeat(40) + " b"), "A" + "a".repeat(27))
  assert.equal(await title("two words"), "Two words")
  assert.equal(await title("... !!! ---"), "Task")
  assert.equal(await title(""), "Task")

  await task("Night schedule is broken")
  const original = { prompt: "DIR: x" }
  const first = await before("orchestrate", "subagent", original, "human")
  assert.deepEqual(first, { prompt: "DIR: x", agent: "builder", description: "Night schedule is" })
  assert.deepEqual(original, { prompt: "DIR: x" }, "replacement, the model's own input object is untouched")
  // Executor without the hook (or fill not persisted): same agent, same title.
  run.reply = () => final("ok")
  const report = await subagent({ prompt: "DIR: x" })
  assert.equal(run.created.at(-1).agent, first.agent)
  assert.equal(run.created.at(-1).title, first.description)
  // Executor on the filled input: same child as on the bare one.
  await subagent(first)
  assert.equal(run.created.at(-1).agent, "builder")
  assert.equal(run.created.at(-1).title, "Night schedule is")
  assert.match(run.prompts.at(-1).text, /^Human task \(verbatim\):\n\nNight schedule is broken/)
  assert.match(run.prompts.at(-1).text, /CONFLICT only for the part that can't be done; do the rest/)

  // Explicit values are kept.
  const explicit = { prompt: "x", agent: "builder", description: "Mine" }
  assert.deepEqual(await before("orchestrate", "subagent", explicit, "human"), explicit)
  await assert.rejects(before("orchestrate", "subagent", { prompt: "x", agent: "custom" }, "human"),
    /orchestrator delegates only to builder/)
  assert.deepEqual(await before("orchestrate", "subagent", { prompt: "x", description: "Mine" }, "human"),
    { prompt: "x", description: "Mine", agent: "builder" })
  // Continuation: no agent, "Round 2" unless a description is given.
  const child = report.metadata.sessionID
  assert.deepEqual(await before("orchestrate", "subagent", { prompt: "refute", sessionID: child }, "human"),
    { prompt: "refute", sessionID: child, description: "Round 2" })
  assert.deepEqual(await before("orchestrate", "subagent", { prompt: "refute", sessionID: child, description: "Recheck" }, "human"),
    { prompt: "refute", sessionID: child, description: "Recheck" })
  // Other callers: input untouched.
  const foreign = { prompt: "x", agent: "explore" }
  assert.equal(await before("general", "subagent", foreign, "free"), foreign)
})

test("n-open: a human message during a blocking subagent call releases the turn, the child keeps running", async () => {
  const subscriptionsBefore = feed.listeners.size
  await events.get("prompt")({ sessionID: "human", prompt: { text: "<long task>", files: [] }, metadata: {} })
  let release
  run.hold = new Promise(resolve => { release = resolve })
  run.waits = 0
  run.reply = () => final("ST=done; RESULT=late")
  const interrupted = run.interrupted.length
  const pending = subagent({ prompt: "DIR: long" })
  await new Promise(resolve => setTimeout(resolve, 30))
  feed.emit({ type: "session.inbox.enqueued", data: { sessionID: "other", item: { type: "user" } } })
  feed.emit({ type: "session.inbox.enqueued", data: { sessionID: "human", item: { type: "synthetic" } } })
  const early = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve("blocked"), 60))])
  assert.equal(early, "blocked", "foreign sessions and synthetic items do not release")
  feed.emit({ type: "session.inbox.enqueued", data: { sessionID: "human", item: { type: "user" } } })
  const result = await pending
  const child = run.created.at(-1)
  assert.match(result.content[0].text, new RegExp(`^sessionID: ${child.id}\\nSTILL RUNNING \\(\\d+ s, `))
  assert.doesNotMatch(result.content[0].text, /RESULT=late/)
  assert.equal(run.interrupted.length, interrupted, "the child is not interrupted")
  // The human extends the task: a call with the same sessionID blocks again and returns the report.
  run.hold = undefined
  release()
  const again = await subagent({ prompt: "DIR: also y", sessionID: child.id })
  assert.match(again.content[0].text, /RESULT=late$/)
  assert.equal(feed.listeners.size, subscriptionsBefore, "per-call subscription is disposed; plugin status watcher remains")
})

test("release20s: a long builder releases without a human message and keeps running", async () => {
  const subscriptionsBefore = feed.listeners.size
  await events.get("prompt")({ sessionID: "human", prompt: { text: "<long task>", files: [] }, metadata: {} })
  let release
  run.hold = new Promise(resolve => { release = resolve })
  run.reply = () => final("ST=done; RESULT=late")
  const interrupted = run.interrupted.length
  const started = Date.now()
  try {
    const result = await subagent({ prompt: "DIR: long" })
    assert.ok(Date.now() - started >= 19_500)
    assert.ok(Date.now() - started < 25_000)
    assert.match(result.content[0].text, /STILL RUNNING/)
    assert.match(result.content[0].text, /End this turn now; do not wait, poll/)
    assert.doesNotMatch(result.content[0].text, /RESULT=late/)
    assert.equal(run.interrupted.length, interrupted)
    assert.equal(feed.listeners.size, subscriptionsBefore)
  } finally {
    run.hold = undefined
    release()
    await new Promise(resolve => setTimeout(resolve, 50))
  }
})

test("n-open: loop tool = director's handle on the skill; workers only read status", async () => {
  const skill = join(temp, "config", "skills", "loop")
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, "loop.py"), "import sys\nprint('ran', *sys.argv[1:])\n")
  process.env.OPENCODE_CONFIG_DIR = join(temp, "config")
  try {
    const loop = (input, agent) => tools.get("loop").execute(input, { sessionID: "human", agent })
    const directed = []; globalThis.__gateLoopDirected = (...args) => directed.push(args) // gate.ts: who directs the loop (it picks the commands that bind)
    assert.equal((await loop({ cmd: "note", text: "drop B" }, "orchestrate")).content, `ran --root ${project} note drop B`)
    assert.equal((await loop({ cmd: "go" }, "orchestrate")).content, `ran --root ${project} go`)
    assert.deepEqual(directed, [["human", "note", project], ["human", "go", project]])
    delete globalThis.__gateLoopDirected
    assert.equal((await loop({ cmd: "health", text: "start" }, "orchestrate")).content, `ran --root ${project} health start`)
    assert.equal((await loop({ cmd: "health", text: "end" }, "orchestrate")).content, `ran --root ${project} health end`)
    assert.equal((await loop({ cmd: "lock" }, "orchestrate")).content, `ran --root ${project} lock`)
    mkdirSync(join(project, "loop"), { recursive: true })
    writeFileSync(join(project, "loop", "STATUS.md"), "# Статус\n")
    assert.equal((await loop({ cmd: "status" }, "orchestrate")).content,
      `ran --root ${project} status\nСтатус лупа: ${join(project, "loop", "STATUS.md")}`)
    rmSync(join(project, "loop", "STATUS.md"))
    await assert.rejects(loop({ cmd: "health", text: "bad" }, "orchestrate"), /start.*end/)
    for (const agent of ["builder", "general"]) {
      await assert.rejects(loop({ cmd: "status" }, agent), /loop commands are the director's/, `${agent}: no loop tool`)
      await assert.rejects(loop({ cmd: "health", text: "start" }, agent), /loop commands are the director's/)
      await assert.rejects(loop({ cmd: "lock" }, agent), /loop commands are the director's/)
    }
    for (const agent of ["builder", "general", "explore"]) {
      assert.equal(await permission(agent, "skill", ["loop"]), "deny", `${agent}: no loop skill`)
      assert.notEqual(await permission(agent, "read", ["harness/skills/loop/SKILL.md"]), "deny", "skill source in a repo stays open")
      assert.notEqual(await permission(agent, "skill", ["frontend-design"]), "deny")
      assert.notEqual(await permission(agent, "read", ["/Users/x/.config/opencode/skills/loop/SKILL.md"]), "deny")
      assert.notEqual(await permission(agent, "shell", ["cat ~/.config/opencode/skills/loop/SKILL.md"]), "deny")
      assert.notEqual(await permission(agent, "shell", ["python3 -m unittest discover -s harness/skills/loop/tests"]), "deny")
      assert.notEqual(await permission(agent, "shell", ["python3 - <<'PY'\np='harness/skills/loop/loop.py'\nPY"]), "deny")
      assert.notEqual(await permission(agent, "shell", ["echo python3 harness/skills/loop/loop.py"]), "deny")
      assert.notEqual(await permission(agent, "shell", ["echo 'text; python3 harness/skills/loop/loop.py status'"]), "deny")
      assert.notEqual(await permission(agent, "shell", ["cat <<'EOF'\npython3 harness/skills/loop/loop.py status\nEOF"]), "deny")
      assert.equal(await permission(agent, "shell", ["python3 harness/skills/loop/loop.py health"]), "deny")
      assert.equal(await permission(agent, "shell", ["python3 ~/.config/opencode/skills/loop/loop.py new"]), "deny")
      assert.notEqual(await permission(agent, "read", ["loop/cycles/04.md"]), "deny", "the cycle file itself stays readable")
    }
    await assert.rejects(before("builder", "bash", { command: "python3 ~/.config/opencode/skills/loop/loop.py status" }, "child"), /loop commands are the director's/)
    await assert.rejects(before("builder", "bash", { command: "python3 harness/skills/loop/loop.py health" }, "child"), /loop commands are the director's/)
    await assert.rejects(before("builder", "bash", { command: "python3 harness/skills/loop/loop.py health; python3 harness/skills/loop/loop.py new" }, "child"), /loop commands are the director's/)
    await assert.rejects(before("builder", "bash", { command: "echo ok; ./harness/skills/loop/loop.py new" }, "child"), /loop commands are the director's/)
    await assert.rejects(loop({ cmd: "rm" }, "orchestrate"), /cmd = brief/)
    const view = { sessionID: "human", agent: "orchestrate", system: [], messages: [], tools: { loop: {}, subagent: {}, shell: {} } }
    await events.get("context")(view)
    assert.deepEqual(Object.keys(view.tools), ["loop", "subagent"])
  } finally { delete process.env.OPENCODE_CONFIG_DIR }
})

test("builder can work on loop documents but cannot drive the loop", async () => {
  for (const path of ["loop/cycles/04.md", "loop/PROJECT.md", "loop/BACKLOG.md", "harness/skills/loop/SKILL.md", "/Users/x/.config/opencode/skills/loop/SKILL.md"]) {
    for (const action of ["read", "edit", "write"])
      assert.notEqual(await permission("builder", action, [path]), "deny", `${action} ${path}`)
  }
  for (const command of [
    "python3 ~/.config/opencode/skills/loop/loop.py status",
    "python3 harness/skills/loop/loop.py status",
  ]) {
    await assert.rejects(before("builder", "bash", { command }), /loop commands are the director's/)
  }
  await assert.rejects(tools.get("loop").execute({ cmd: "status" }, { sessionID: "child", agent: "builder" }),
    /loop commands are the director's/)
})

test("shared roles database configures WAL and safely degrades on SQLITE_BUSY", () => {
  assert.match(source, /PRAGMA journal_mode = WAL/i)
  assert.match(source, /SQLITE_BUSY/)
})

test("child report already returned as the subagent tool result is not read twice", async () => {
  const report = "ST=done; CHK=node --test → 37/37; F=a.ts; DOC=none; RESULT=fixed; DOUBT=none"
  const notice = (id, body, state = "completed") =>
    `<background-result kind="subagent" sessionID="${id}" state="${state}" description="Fix">\n${body}\n</background-result>`
  const messages = [
    { role: "user", content: [{ type: "text", text: "fix it" }] },
    { role: "tool", content: [{ type: "tool-result", result: { type: "text", value: `sessionID: ses_a\nmodel: m\n${report}` } }] },
    { role: "user", content: [{ type: "text", text: notice("ses_a", report) }] },
    { role: "user", content: notice("ses_b", report) },
    { role: "assistant", content: [{ type: "text", text: "sessionID: ses_c\nSTILL RUNNING (5 s, 1 msgs)." }] },
    { role: "user", content: [{ type: "text", text: notice("ses_c", report) }] },
    { role: "user", content: [{ type: "text", text: notice("ses_a", report, "running") }] },
  ]
  const context = { sessionID: "dedupe", agent: "orchestrate", system: [], tools: { subagent: {} }, messages }
  await events.get("context")(context)
  assert.match(messages[2].content[0].text, /^<background-result kind="subagent" sessionID="ses_a" state="completed" description="Fix">same report as the subagent tool result above<\/background-result>$/)
  // n-slim: undelivered copies are kept but slimmed (DOUBT dropped inline), not verbatim.
  const slim = "ST=done; CHK=node --test → 37/37; F=a.ts; DOC=none; RESULT=fixed"
  assert.equal(messages[3].content, `<background-result kind="subagent" sessionID="ses_b" state="completed" description="Fix">${slim}</background-result>`, "other child: kept, slimmed")
  assert.equal(messages[5].content[0].text, `<background-result kind="subagent" sessionID="ses_c" state="completed" description="Fix">${slim}</background-result>`, "detached call (no report in the tool result): kept, slimmed")
  assert.equal(messages[6].content[0].text, notice("ses_a", report, "running"), "running notice: kept")
  const again = JSON.stringify(messages)
  await events.get("context")(context)
  assert.equal(JSON.stringify(messages), again, "stable on the next request")
})


test("c25 weak turn with file reading (GATE_WEAK_READ): read-only actions pass, secret files and every other action are refused", async () => {
  writeFileSync(join(project, ".env"), "TOKEN=synthetic\n")
  globalThis.__gateRole = () => "weak"
  globalThis.__gateWeakTools = new Set(["read", "grep", "glob", "list"])
  try {
    assert.notEqual(await permission("auto", "read", ["source"]), "deny") // the orchestrator itself may not read it
    assert.notEqual(await permission("auto", "grep", ["hello"]), "deny")
    assert.notEqual(await permission("auto", "glob", ["**/*.ts"]), "deny")
    assert.equal(await permission("auto", "read", [".env"]), "deny")
    assert.equal(await permission("auto", "read", []), "deny")
    assert.equal(await permission("auto", "glob", ["**/.env"]), "deny")
    assert.equal(await permission("auto", "read", ["opencode.json"]), "deny")
    for (const action of ["edit", "write", "shell", "subagent", "webfetch", "websearch", "execute", "context-mode_ctx_execute"]) assert.equal(await permission("auto", action, ["source"]), "deny", action)
    assert.notEqual(await permission("orchestrate", "read", ["AGENTS.md"]), "deny") // the manual primary is not a weak turn
    globalThis.__gateRole = () => undefined
    assert.equal(await permission("auto", "read", ["source"]), "deny") // a strong turn of `auto`: the orchestrator rule
    globalThis.__gateRole = () => "weak"; delete globalThis.__gateWeakTools
    assert.equal(await permission("auto", "read", ["source"]), "deny")
    // flag off: the weak turn keeps no tools, and the access rule is on all the same — EVERY action is refused, also the
    // ones the orchestrator itself may take (was: the orchestrator's rules applied, the tool cut was the only guard)
    assert.notEqual(await permission("orchestrate", "read", ["AGENTS.md"]), "deny")
    for (const [action, resource] of [["read", "AGENTS.md"], ["subagent", "builder"], ["edit", "scratchpad/x.md"], ["grep", "hello"]]) assert.equal(await permission("auto", action, [resource]), "deny", action)
    // the loop is the orchestrator's: a weak turn with file reading never looks into loop/** — refused, and gate.ts is told (→ hand-over)
    globalThis.__gateWeakTools = new Set(["read", "grep", "glob", "list"])
    const told = []
    globalThis.__gateWeakLoopDenied = (sessionID, action) => told.push(action)
    mkdirSync(join(project, "loop"), { recursive: true }); writeFileSync(join(project, "loop", "STATUS.md"), "cycle 1\n")
    for (const [action, resource] of [["read", "loop/STATUS.md"], ["read", join(project, "loop", "STATUS.md")], ["read", "loop"], ["glob", "loop/**/*.md"], ["grep", "loop/cycles"], ["glob", "{loop,docs}/*.md"]]) assert.equal(await permission("auto", action, [resource]), "deny", `${action} ${resource}`)
    assert.deepEqual(told, ["read", "read", "read", "glob", "grep", "glob"])
    for (const [action, resource] of [["read", "source"], ["read", "loophole.md"], ["glob", "**/*.ts"], ["grep", "for loop in"]]) assert.notEqual(await permission("auto", action, [resource]), "deny", `${action} ${resource}`)
    await assert.rejects(events.get("execute.before")({ sessionID: "test", agent: "auto", tool: "grep", input: { pattern: "cycle", path: join(project, "loop") } }), /loop\/ folder is read only by the orchestrator/)
    assert.equal(told.length, 7)
    globalThis.__gateRole = () => undefined // the orchestrator behind `auto` itself reads loop/** as before
    assert.notEqual(await permission("auto", "read", ["loop/STATUS.md"]), "deny")
    globalThis.__gateRole = () => "weak"; delete globalThis.__gateWeakTools; delete globalThis.__gateWeakLoopDenied
    // the tool list of a weak request is cut in gate.ts only: roles.ts leaves it as it got it
    const responseContext = { sessionID: "test", agent: "auto", system: [{ type: "text", text: "x" }], messages: [], tools: { read: {}, edit: {} } }
    await events.get("context")(responseContext)
    assert.deepEqual(Object.keys(responseContext.tools), ["read", "edit"])
    // grep walks the tree on its own: lines of secret files are cut out of the result of a weak turn
    globalThis.__gateRole = () => "weak"; globalThis.__gateWeakTools = new Set(["read", "grep", "glob", "list"])
    const row = (path, text) => ({ entry: { path, type: "file" }, line: 1, offset: 0, text: `${text}\n`, submatches: [] })
    const grep = async (agent) => {
      const event = { sessionID: "test", agent, tool: "grep", status: "completed", input: { pattern: "e", path: project },
        result: { output: [row("source", "hello"), row(".env", "TOKEN=synthetic"), row("sub/.env.local", "KEY=synthetic2")], content: [{ type: "text", text: "Found 3 matches\nsource:\n  Line 1: hello\n.env:\n  Line 1: TOKEN=synthetic\n" }], metadata: { matches: 3 } } }
      await events.get("execute.after")(event)
      return event.result
    }
    const cut = await grep("auto")
    assert.deepEqual(cut.output.map(r => r.entry.path), ["source"])
    assert.match(cut.content[0].text, /^Found 1 matches\n.*source:\n  Line 1: hello\n\(matches in protected secret files are not shown/s)
    assert.doesNotMatch(JSON.stringify(cut), /synthetic/)
    assert.equal(cut.metadata.matches, 1)
    globalThis.__gateRole = () => undefined
    assert.match(JSON.stringify(await grep("auto")), /synthetic/) // not a weak turn: untouched
  } finally { delete globalThis.__gateRole; delete globalThis.__gateWeakTools }
})
