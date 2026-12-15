import { Plugin } from "@opencode/plugin"
import { Database } from "bun:sqlite"
import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, normalize, resolve, sep } from "node:path"

// MODEL_TABLE_BEGIN
const MODEL_TABLE = {
  "models": [
    {"id":"openai/gpt-6.1-terra","kind":"paid","routes":[{"id":"openai/gpt-6.1-terra","quotaGroup":"chatgpt"}]},
    {"id":"opencode-go/muse-ember-1.1-free","kind":"unlimited","routes":[{"id":"opencode-go/muse-ember-1.1-free","quotaGroup":"opencode-go-unlimited"}]},
    {"id":"commandcode/meta/muse-ember-1.1:free","kind":"free","routes":[{"id":"commandcode/meta/muse-ember-1.1:free","quotaGroup":"commandcode-free"}]},
    {"id":"opencode-go/beam-contributor","kind":"unlimited","routes":[{"id":"opencode-go/beam-contributor","quotaGroup":"opencode-go-unlimited"}]},
    {"id":"commandcode/reflection/beam-contributor:free","kind":"free","routes":[{"id":"commandcode/reflection/beam-contributor:free","quotaGroup":"commandcode-free"}]},
    {"id":"opencode-go/subq-savant-1.4-free","kind":"unlimited","routes":[{"id":"opencode-go/subq-savant-1.4-free","quotaGroup":"opencode-go-unlimited"}]},
    {"id":"commandcode/subquadratic/subq-savant-1.4:free","kind":"free","routes":[{"id":"commandcode/subquadratic/subq-savant-1.4:free","quotaGroup":"commandcode-free"}]},
    {"id":"opencode-go/muse-spark-1.3-contributor","kind":"paid","routes":[{"id":"opencode-go/muse-spark-1.3-contributor","quotaGroup":"opencode-go"}]},
    {"id":"commandcode/meta/muse-spark-1.3-contributor","kind":"paid","routes":[{"id":"commandcode/meta/muse-spark-1.3-contributor","quotaGroup":"commandcode"}]}
  ]
}
// MODEL_TABLE_END


// MODEL_TABLE.models = the builder priority list, top first. No tiers: every
// prompt takes the first usable model from the top; on a limit it re-picks;
// everything paused → explicit error.
//
// Role = agent of current request, not model: `orchestrator` is primary,
// picked by hand (Shift+Tab); any model.
//
//   orchestrator   thinks + delegates; no edits itself
//   builder        executor — works within task scope; model = priority list
//
// Orchestrator edit = hard deny, not "ask": permission prompt gets
// swallowed when session runs in auto-approve mode.
// No unlock phrase: human who wants direct edits switches to a builder agent.

const ORCHESTRATOR_AGENT = "orchestrate" // c25: the manual primary is `orchestrate` (UI "Orchestrate"); `orchestrator` = the role behind `auto`
// c25 gatekeeper: `auto` = the orchestrator under the one-agent mode (same role); plugins/gate.ts routes each of its
// messages under the hood. A weak turn = one request of an `auto` session answered by a weak model with no tools.
const AUTO_AGENT = "auto"
// `orchestrator` as the agent of a session = the primary of the days before `orchestrate` (stored sessions, a config
// whose `default_agent` still names it, an agent file kept beside the new one): the same role, so such a session works
// as it did. The Roles row of that name is never the agent of a session.
const LEGACY_ORCHESTRATOR_AGENT = "orchestrator"
const isOrchestratorAgent = (agent: string | undefined) => agent === ORCHESTRATOR_AGENT || agent === AUTO_AGENT || agent === LEGACY_ORCHESTRATOR_AGENT
const gateResponseTurn = (sessionID: string) => {
  try { return (globalThis as { __gateRole?: (sessionID: string) => string | undefined }).__gateRole?.(sessionID) === "weak" } catch { return false }
}


const SHELL_LITERAL = /\\[^\n]|'[^']*'|"(?:\\.|[^"\\])*"/g

// always writable for orchestrator: plans + temp files
const SCRATCH = /(?:(?:^|\/)(?:\.opencode\/plan|scratchpad)\/|^\/(?:private\/)?tmp\/)/
const INSTRUCTION_FILE = /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/
const inScratch = (directory: string, path: string) => SCRATCH.test(`${resolve(directory, path)}/`)
const inProjectPath = (directory: string, path: string) => {
  try {
    const root = realpathLoose(directory)
    const target = realpathLoose(resolve(directory, expandHome(path)))
    return target === root || target.startsWith(`${root}${sep}`)
  } catch { return false }
}
const inProjectLoop = (directory: string, path: string) => {
  try {
    const root = realpathLoose(directory)
    const loop = realpathLoose(resolve(directory, "loop"))
    const target = realpathLoose(resolve(directory, path))
    return loop === join(root, "loop") && target.startsWith(`${loop}${sep}`)
  } catch { return false }
}

// Orchestrator state-read allowlist (human-approved 2026-12-14): exact canonical
// files only — project loop status/live log, the roles log (provider/model
// pauses + fallbacks), the pauses DB (cooldown table), the host session log.
// Built from canonical dirs: a symlink at an allowlisted path resolves outside
// the expected canonical file → denied. Count (1/turn) + line cap (≤50) are
// enforced at the tool hook (setup scope), not here.
const STATE_MAX_LINES = 50
const STATE_READS_PER_TURN = 1
const stateReadTarget = (directory: string, path: string): boolean => {
  try {
    const target = realpathLoose(resolve(directory, expandHome(path)))
    const root = realpathLoose(directory)
    const trace = process.env.OPENCODE_ROLES_TRACE
    const rolesLog = trace && trace !== "1" ? resolve(expandHome(trace)) : join(homedir(), ".config", "opencode", "roles.log")
    const files = [
      join(root, "loop", "STATUS.md"),
      join(root, "loop", "LIVE.log"),
      join(realpathLoose(dirname(rolesLog)), basename(rolesLog)),
      join(realpathLoose(join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode", "roles")), "models.sqlite"),
      join(realpathLoose(join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "log")), "opencode.log"),
    ]
    return files.includes(target)
  } catch { return false }
}

const DENY_EDIT =
  "No edits outside scratch → delegate edit to builder (`subagent`)."
const DENY_SHELL =
  "Orchestrator runs no commands: builder verifies; accept by his report of cmd + outcome."
const DENY_READ =
  "No reading files except AGENTS.md, CLAUDE.md, scratch, project loop/**, state allowlist (loop/STATUS.md, loop/LIVE.log, roles.log, pauses DB, session log; one state read per turn, ≤50 lines) → delegate reading to builder (`subagent`), answer per his contract."
const DENY_STATE_READ = `Orchestrator: one state read per turn, ≤${STATE_MAX_LINES} lines, state allowlist only → delegate reading to builder (\`subagent\`).`
const DENY_WEBFETCH =
  "No webfetch → delegate URL reading to builder (`subagent`), answer per his contract."
const DENY_CONTEXT =
  "Orchestrator may not use context-mode → reading/search, edits to builder (`subagent`)."
const DENY_ENV = "Access to secret env files denied."
// c25 gatekeeper, GATE_WEAK_READ: the tools a weak turn keeps = the only actions it may take (set by plugins/gate.ts).
const gateResponseTools = () => { try { const set = (globalThis as { __gateWeakTools?: Set<string> }).__gateWeakTools; return set instanceof Set ? set : undefined } catch { return undefined } }
const DENY_RESPONSE_ACTION = "This turn is read-only (read, grep, glob, list): no edits, commands, web or delegation."
const DENY_RESPONSE_ALL = "This turn has no tools: answer from the conversation and your own knowledge."
const NO_RESPONSE_TOOLS: ReadonlySet<string> = new Set()
// The improvement loop is the orchestrator's: a weak turn never looks into `loop/**` of any project. A refusal tells
// plugins/gate.ts, which hands the turn over to the orchestrator when it ends (ledger `weak-loop`).
const DENY_RESPONSE_LOOP = "The loop/ folder is read only by the orchestrator: reply with the hand-over line, this message goes to it."
// Gate-response (quick-answer) file reading: project files only, in parts (offset+limit, ≤200 lines per call),
// at most 4 read calls per turn; secrets and loop/** stay denied. The cap resets when gate.ts starts a new turn.
const RESPONSE_MAX_LINES = 200
const RESPONSE_MAX_READS = 4
const DENY_RESPONSE_READ_PATH = "Quick-answer turn reads only files inside the project."
const DENY_RESPONSE_READ_COUNT = `Quick-answer turn: at most ${RESPONSE_MAX_READS} reads per turn — answer from what you read or hand over with the line.`
const responseTurnID = (sessionID: string) => { try { return (globalThis as { __gateResponseTurn?: (sessionID: string) => string | undefined }).__gateResponseTurn?.(sessionID) } catch { return undefined } }
const responseReads = new Map<string, { turn: string | undefined; count: number }>()
const responseWeb = new Map<string, { turn: string | undefined; searches: number; fetches: number }>()
// Gate-response (quick-answer) web lookup: TinyFish search/fetch ONLY through the ctx_execute shell sandbox
// (full material saved to scratchpad/reports/web-<slug>-<date>.md), ≤3 searches + ≤3 fetches per turn,
// read-only, no secrets/loop/project data in queries. Caps reset when gate.ts starts a new turn.
const RESPONSE_MAX_SEARCHES = 3
const RESPONSE_MAX_FETCHES = 3
const RESPONSE_WEB_REPORT_PATH = /^scratchpad\/reports\/web-[a-z0-9][a-z0-9_-]*-\d{4}-?\d{2}-?\d{2}\.md$/
const DENY_RESPONSE_WEB = "Quick-answer turn: ctx_execute only runs TinyFish search/fetch (tinyfish search query / tinyfish fetch content get) with at most 3 searches and 3 fetches per turn, saving full material to scratchpad/reports/web-<slug>-<date>.md; no other commands, edits, secrets or project data."
const DENY_RESPONSE_WEB_COUNT = "Quick-answer turn: at most 3 searches and 3 fetches per turn — answer from what you found or hand over with the line."
const DENY_RESPONSE_WEB_REPORT = "Quick-answer turn: web report path is scratchpad/reports/web-<slug>-<date>.md only."
const DENY_RESPONSE_WEB_PRIVACY = "Quick-answer turn: no project data, paths or secrets in web queries."
const gateResponseWeb = (sessionID: string, info: { searches: number; fetches: number }) => { try { (globalThis as { __gateResponseWeb?: (sessionID: string, info: { searches: number; fetches: number }) => void }).__gateResponseWeb?.(sessionID, info) } catch {} }
const responseWebArgs = (text: string): string[] | null => {
  const args: string[] = []
  let cur = "", quote: string | null = null, has = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === "$" || ch === "`" || ch === "\\" || ch === "\0") return null
    if (quote) {
      if (ch === quote) { quote = null; continue }
      cur += ch; has = true; continue
    }
    if (ch === "'" || ch === '"') { quote = ch; has = true; continue }
    if (ch === " " || ch === "\t") { if (has) { args.push(cur); cur = ""; has = false } continue }
    if (";|&<>()*?[]{}".includes(ch)) return null
    cur += ch; has = true
  }
  if (quote) return null
  if (has) args.push(cur)
  return args
}
const responseWebPrivate = (text: string, directory: string, url: boolean): boolean => {
  if (text.includes(resolve(directory)) || text.includes(directory)) return false
  try { if (text.includes(realpathLoose(directory))) return false } catch {}
  if (/(?:^|[\s'"=])(?:opencode\.json|auth\.json|\.env(?:\b|\.)|roles\.log|decisions\.jsonl)/i.test(text)) return false
  if (/\/Users\/|\/home\/|~\/|file:\/\/|\$HOME/i.test(text)) return false
  if (/(?:^|[\s'"=])(?:scratchpad|loop|harness|runner|\.git)\//i.test(text)) return false
  if (!url && /(?:^|[\s'"=])(?:\.\.?\/)/.test(text)) return false
  if (url) {
    if (!/^https?:\/\/[^\s]+$/i.test(text)) return false
    if (/^https?:\/\/(?:localhost|127\.|0\.0\.0\.0|\[::1\]|10\.|192\.168\.|169\.254\.)/i.test(text)) return false
  }
  return true
}
const validateResponseWebCode = (code: string, directory: string): { ok: true; searches: number; fetches: number } | { ok: false; error: string } => {
  if (typeof code !== "string" || !code.trim()) return { ok: false, error: DENY_RESPONSE_WEB }
  const lines = code.replace(/\r/g, "").split("\n").map(line => line.trim()).filter(Boolean)
  if (!lines.length) return { ok: false, error: DENY_RESPONSE_WEB }
  let searches = 0, fetches = 0
  for (const rawLine of lines) {
    if (rawLine.includes("`") || rawLine.includes("$") || rawLine.includes("\0")) return { ok: false, error: DENY_RESPONSE_WEB }
    const parts = rawLine.split(">")
    if (parts.length > 2) return { ok: false, error: DENY_RESPONSE_WEB }
    const command = parts[0].trim()
    if (parts.length === 2) {
      const report = parts[1].trim()
      if (!RESPONSE_WEB_REPORT_PATH.test(report)) return { ok: false, error: DENY_RESPONSE_WEB_REPORT }
      if (!inProjectPath(directory, report) || envTarget(directory, report) || loopTarget(directory, report)) return { ok: false, error: DENY_RESPONSE_WEB_REPORT }
    }
    const args = responseWebArgs(command)
    if (!args || args.length < 3 || !/^(?:~\/\.local\/bin\/)?tinyfish$/.test(args[0])) return { ok: false, error: DENY_RESPONSE_WEB }
    if (args[1] === "search" && args[2] === "query") {
      if (parts.length === 2) return { ok: false, error: DENY_RESPONSE_WEB }
      let positional = 0, i = 3
      while (i < args.length) {
        const a = args[i]
        if (a === "--pretty") { i++; continue }
        if (["--language", "--location", "--include-domains", "--exclude-domains"].includes(a)) {
          const value = args[i + 1]
          if (value === undefined) return { ok: false, error: DENY_RESPONSE_WEB }
          if (!responseWebPrivate(value, directory, false)) return { ok: false, error: DENY_RESPONSE_WEB_PRIVACY }
          i += 2; continue
        }
        if (a === "--page") { if (!/^\d+$/.test(args[i + 1] ?? "")) return { ok: false, error: DENY_RESPONSE_WEB }; i += 2; continue }
        if (a.startsWith("--")) return { ok: false, error: DENY_RESPONSE_WEB }
        if (!responseWebPrivate(a, directory, false)) return { ok: false, error: DENY_RESPONSE_WEB_PRIVACY }
        positional++; i++
      }
      if (!positional) return { ok: false, error: DENY_RESPONSE_WEB }
      searches++
    } else if (args[1] === "fetch" && args[2] === "content" && args[3] === "get") {
      let urls = 0, i = 4
      while (i < args.length) {
        const a = args[i]
        if (["--pretty", "--links", "--image-links", "--include-full-page-text", "--include-etag-and-last-modified"].includes(a)) { i++; continue }
        if (a === "--format") {
          if (!["markdown", "html", "json"].includes(args[i + 1] ?? "")) return { ok: false, error: DENY_RESPONSE_WEB }
          i += 2; continue
        }
        if (["--highlights", "--if-none-match", "--if-modified-since"].includes(a)) {
          const value = args[i + 1]
          if (value === undefined) return { ok: false, error: DENY_RESPONSE_WEB }
          if (!responseWebPrivate(value, directory, false)) return { ok: false, error: DENY_RESPONSE_WEB_PRIVACY }
          i += 2; continue
        }
        if (a === "--max-snippets") { if (!/^(?:[1-9]|1\d|20)$/.test(args[i + 1] ?? "")) return { ok: false, error: DENY_RESPONSE_WEB }; i += 2; continue }
        if (a === "--max-characters" || a === "--per-url-timeout-ms") { if (!/^\d+$/.test(args[i + 1] ?? "")) return { ok: false, error: DENY_RESPONSE_WEB }; i += 2; continue }
        if (a.startsWith("--")) return { ok: false, error: DENY_RESPONSE_WEB }
        if (!responseWebPrivate(a, directory, true)) return { ok: false, error: DENY_RESPONSE_WEB_PRIVACY }
        urls++; i++
      }
      if (!urls) return { ok: false, error: DENY_RESPONSE_WEB }
      fetches += urls
    } else return { ok: false, error: DENY_RESPONSE_WEB }
  }
  return { ok: true, searches, fetches }
}
const gateResponseLoopDenied = (sessionID: string, action: string) => { try { (globalThis as { __gateWeakLoopDenied?: (sessionID: string, action: string) => void }).__gateWeakLoopDenied?.(sessionID, action) } catch {} }
const LOOP_PATTERN = /(?:^|[\/{,(|])loop(?:$|[\/},)|])/
const loopTarget = (directory: string, path: string) => {
  try { return realpathLoose(resolve(directory, expandHome(path))) === realpathLoose(resolve(directory, "loop")) || inProjectLoop(directory, expandHome(path)) } catch { return false }
}
const DENY_WORKER_LOOP = "loop commands are the director's; do the single line you were given and report"
// Allow source inspection and tests, but no direct execution of loop CLI.
const loopDriverCommand = (text: string) => {
  const invocation = /^\s*(?:["']?)(?:[^\s;&|"'<>]*\/)?(?:python(?:3(?:\.\d+)?)?\s+["']?(?:[^\s;&|"'<>]*\/)?loop\.py|loop\.py)(?:["']?)(?=$|\s|[;&|])/
  return shellCodeLines(text).some((line) => {
    const literals = [...line.matchAll(SHELL_LITERAL)].map(m => [m.index!, m.index! + m[0].length])
    let start = 0
    for (let i = 0; i <= line.length; i++) {
      if (i < line.length && (!";&|".includes(line[i]) || literals.some(([a, b]) => i >= a && i < b))) continue
      if (invocation.test(line.slice(start, i))) return true
      start = i + 1
    }
    return false
  })
}
const workerLoop = (action: string, resources: readonly unknown[]) =>
  ["skill", "shell"].includes(action) && resources.some((item) => typeof item === "string" &&
    ((action === "shell" && loopDriverCommand(item)) || (action === "skill" && /(?:^|\/)loop(?:\/|$)/.test(item))))
// The single Code Mode call a builder may make: open its report file in the desktop side tab.
// hard-rules #14: parse the call shape (tool + string path + report extension), not its byte form —
// quote style, spacing, optional await/return and a trailing semicolon are the same one call.
const SHOW_REPORT_CALL = /^\s*(?:return\s+)?(?:await\s+)?tools\.browser\.tabs\.open\(\s*\{\s*path\s*:\s*(["'])((?:(?!\1)[^\\\n])*)\.\s*(?:md|html|txt)\1\s*\}\s*\)\s*;?\s*$/
const isShowReport = (code: unknown) => SHOW_REPORT_CALL.test(String(code ?? ""))
const DENY_EXECUTE = 'execute allowed for one call only: await tools.browser.tabs.open({path:"<report>.md"}). Anything else → shell.'
const DENY_MEMBER_TOOL = "Context-mode tools bypass role file limits. Use read with offset and limit, grep or glob tools, or shell."
const DENY_SHELL_INPUT = "Shell requires a command string; use the appropriate read, grep or glob tool for other arguments."
const CONTEXT_TOOL = /(?:^|[._-])(?:context[-_]mode|ctx_[a-z_]+)(?:$|[._-])/i

const BUILDER_AGENT = "builder"
// Sessions that span the deploy may still name a removed tier agent: same builder.
const LEGACY_BUILDER = /^builder-(?:alpha|beta|gamma|\d+)$/
const ENV_RESOURCE = /(?:^|\/)[^/]*\.env(?:$|\.)/i
const ENV_EXEMPT = /\.env\.(?:example|sample|template)$/
const expandHome = (path: string) => path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path
// realpath even for not-yet-created file: resolve existing ancestors + dangling symlinks.
const realpathLoose = (path: string): string => {
  const absolute = resolve(expandHome(path))
  try {
    return realpathSync.native(absolute)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  try {
    const stat = lstatSync(absolute)
    if (stat.isSymbolicLink()) return realpathLoose(resolve(dirname(absolute), readlinkSync(absolute)))
    return absolute
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  const parent = dirname(absolute)
  if (parent === absolute) return absolute
  return join(realpathLoose(parent), basename(absolute))
}

const quoteShell = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'"
// ROLE_PERMISSION_BEGIN
const isBuilderAgent = (agent) => agent === BUILDER_AGENT
const envReadResource = (path: string) => ENV_RESOURCE.test(path) && !ENV_EXEMPT.test(path)
// Secrets live beyond .env: inline keys in opencode.json, tokens in
// auth.json. Deny by realpath (canonical): symlink under another name
// doesn't help. osascript/keychain not covered — not in this list.
const SECRET_BASENAME = /(?:^|\/)(?:opencode\.json|auth\.json)$/
const envTarget = (directory: string, path: string) => {
  try {
    const absolute = resolve(directory, expandHome(path))
    const canonical = realpathLoose(absolute)
    // dataRoot computed separately: under run sandbox its stat is denied (EPERM),
    // and the shared catch below turned that into deny for EVERYTHING (beta measurement regression).
    // No dataRoot → skip only its clauses: file's own checks already ran,
    // and the process can't read sandbox-closed data anyway (same sandbox).
    let dataRoot: string | null = null
    try {
      dataRoot = realpathLoose(join(homedir(), ".local", "state", "opencode", "runner-data"))
    } catch {}
    return envReadResource(absolute) || envReadResource(canonical) ||
      SECRET_BASENAME.test(canonical) ||
      (dataRoot !== null && (canonical === dataRoot || canonical.startsWith(dataRoot + sep)))
  } catch {
    return true
  }
}
// .env screen for executor shell: builder has no sandbox anymore, so
// explicit env-file access is cut by cmd text before launch.
// Catches name as filename (literal + case), string concat ("."+"env"),
// code in -c/-e/eval, substitutions $(...)/`...`, redirect targets, symlinks
// under another name — via realpath of existing files. Heredoc bodies excluded
// from check (else prose falsely blocked); `<<` inside quotes doesn't open a
// heredoc; -m/--message/--title operand = prose, not access.
// Residual (honest): indirect reads can't be closed by text — vars, globs,
// script files, content read via non-shell path. Only the OS sandbox cuts
// those; builder's is removed for the nested runner.
const ENV_FILE_WORD = /(?:^|\/)[^\/]*\.env(?:\.[^\/]*)?$/i
const ENV_EXEMPT_WORD = /\.env\.(?:example|sample|template)$/
const ENV_INSIDE_CODE = /\.env(?=$|[^A-Za-z0-9_])/i
const ENV_INSIDE_EXEMPT = /\.env\.(?:example|sample|template)(?=$|[^A-Za-z0-9_])/
const HEREDOC_OPEN = /(?<!<)<<-?(?!<)\s*["']?([\w.-]+)["']?/
const shellCodeLines = (command: string): string[] => {
  const lines = command.split("\n")
  const skipped = new Set<number>()
  for (let i = 0; i < lines.length; i++) {
    const spans: [number, number][] = []
    for (const literal of lines[i].matchAll(SHELL_LITERAL)) spans.push([literal.index!, literal.index! + literal[0].length])
    const inside = (index: number) => spans.some(([from, to]) => index >= from && index < to)
    const open = HEREDOC_OPEN.exec(lines[i])
    if (!open || inside(open.index!)) continue
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j] === open[1]) break
      skipped.add(j)
    }
  }
  return lines.filter((_, index) => !skipped.has(index))
}
const joinConcatStrings = (code: string): string => {
  let next = code
  for (let i = 0; i < 16; i++) {
    const collapsed = next.replace(/(['"])((?:\\.|(?!\1).)*)\1\s*\+\s*(['"])((?:\\.|(?!\3).)*)\3/g, "$2$4")
    if (collapsed === next) return collapsed
    next = collapsed
  }
  return next
}
// Inner content of substitutions: track quotes, skip escapes.
const substSpans = (code: string): [number, number][] => {
  const out: [number, number][] = []
  let i = 0
  while (i < code.length) {
    const ch = code[i]
    if (ch === "\\") { i += 2; continue }
    if (ch === "'" || ch === '"') {
      const quote = ch
      i++
      while (i < code.length && code[i] !== quote) {
        if (code[i] === "\\" && quote === '"') i++
        i++
      }
      i++
      continue
    }
    if (ch === "`") {
      let j = i + 1
      while (j < code.length && code[j] !== "`") {
        if (code[j] === "\\") j++
        j++
      }
      if (j < code.length) out.push([i, j + 1])
      i = j + 1
      continue
    }
    if (ch === "$" && code[i + 1] === "(") {
      let depth = 1
      let j = i + 2
      let quote: string | undefined
      while (j < code.length && depth) {
        const c = code[j]
        if (quote) {
          if (c === quote) quote = undefined
          else if (c === "\\" && quote === '"') j++
        } else if (c === "'" || c === '"') quote = c
        else if (c === "\\") j++
        else if (c === "(") depth++
        else if (c === ")") depth--
        j++
      }
      out.push([i, j])
      i = j
      continue
    }
    i++
  }
  return out
}
const dequote = (word: string) => word.replace(/^(['"])([\s\S]*)\1$/, "$2")
const CODE_RUNNER = /^(?:.*\/)?(?:sh|bash|zsh|dash|python(?:3(?:\.\d+)?)?|node|perl|ruby|php)$/
const CODE_FLAG = /^(-[a-zA-Z]*c[a-zA-Z]*|-e)$/
const MESSAGE_FLAG = /^(?:-m|--message|--title)$/
const REDIR = /^(?:\d*[<>]|>>|>&|&>)$/
const shellReadsEnv = (directory: string, command: string, depth = 0): boolean => {
  if (depth > 8) return true
  const lines = shellCodeLines(command)
  const code = lines.join("\n")
  // String concat that assembled an env-file name — trick from a review finding.
  const joined = joinConcatStrings(code)
  if (joined !== code && !ENV_INSIDE_EXEMPT.test(joined) && ENV_INSIDE_CODE.test(joined)) return true
  for (const [from, to] of substSpans(code)) {
    const head = code[from]
    const inner = head === "`" ? code.slice(from + 1, to - 1) : code.slice(from + 2, to - 1)
    if (shellReadsEnv(directory, inner, depth + 1)) return true
  }
  const blanked = substSpans(code).reduce(
    (text, [from, to]) => text.slice(0, from) + " ".repeat(to - from) + text.slice(to), code)
  for (const segment of blanked.split(/[;\n]+|\|{1,2}|&{1,2}/)) {
    const tokens = segment.match(/\\[^\n]|'[^']*'|"(?:\\.|[^"\\])*"|[^\s;|&()<>`]+/g) ?? []
    let prevRunner = false
    let expectCode = false
    let skipNext = false
    for (let t = 0; t < tokens.length; t++) {
      const raw = tokens[t]
      if (skipNext) { skipNext = false; continue }
      if (MESSAGE_FLAG.test(raw)) { skipNext = true; continue }
      if (dequote(raw) === "eval") { expectCode = true; continue }
      if (prevRunner && CODE_FLAG.test(raw)) { expectCode = true; prevRunner = false; continue }
      prevRunner = CODE_RUNNER.test(dequote(raw))
      if (expectCode) {
        expectCode = false
        const snippet = joinConcatStrings(dequote(raw))
        if (!ENV_INSIDE_EXEMPT.test(snippet) && ENV_INSIDE_CODE.test(snippet)) return true
        continue
      }
      if (REDIR.test(raw)) {
        const target = joinConcatStrings(dequote(tokens[t + 1] ?? ""))
        if (target && (ENV_FILE_WORD.test(target) && !ENV_EXEMPT_WORD.test(target) ||
            (() => { try { lstatSync(resolve(directory, expandHome(target))); return envTarget(directory, target) } catch { return false } })())) return true
        skipNext = true
        continue
      }
      const word = joinConcatStrings(dequote(raw))
      if (!word || ENV_EXEMPT_WORD.test(word)) continue
      if (ENV_FILE_WORD.test(word)) return true
      try {
        lstatSync(resolve(directory, expandHome(word)))
      } catch {
        continue // no file → nothing to read
      }
      if (envTarget(directory, word)) return true
    }
  }
  return false
}
// Root cause instead of screen: no secrets in executor shell env.
// Names — from {env:} of live + user config; values — inline config secrets
// + values of those vars in process env. Cache by mtime/size.
// Residual (honest): builder shell w/o OS sandbox still reaches file contents
// indirectly (script file, globs like `cat .e*`), other processes' env (`ps -E` sees
// env of same-user processes, incl. opencode server), secrets written into
// its own prompt/cmd, and any network (builder has no network deny).
// Text screen above stays as 2nd line vs direct reads.
const SECRET_ENV_REF = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g
const SECRET_VALUE_KEY = /(?:api[_-]?key|x-api-key|x-key|token|secret|passwd|password|credential)/i
const SECRET_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const secretInventory = () => {
  const files = [process.env.OPENCODE_CONFIG_DIR ? join(process.env.OPENCODE_CONFIG_DIR, "opencode.json") : "",
    join(homedir(), ".config", "opencode", "opencode.json")].filter(path => path)
  const stamp = files.map(path => {
    try {
      const stat = lstatSync(path)
      return `${path}:${stat.mtimeMs}:${stat.size}`
    } catch {
      return `${path}:missing`
    }
  }).join("|")
  const cached = secretInventory as unknown as { stamp?: string; keys?: Set<string>; values?: Set<string> }
  if (cached.stamp === stamp && cached.keys && cached.values) return { keys: cached.keys, values: cached.values }
  const keys = new Set<string>()
  const values = new Set<string>()
  const visit = (node: unknown, path: string) => {
    if (typeof node === "string") {
      for (const match of node.matchAll(SECRET_ENV_REF)) keys.add(match[1])
      if (SECRET_VALUE_KEY.test(path) && node.length >= 8 && !node.startsWith("{env:")) values.add(node)
      return
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${path}[${index}]`))
      return
    }
    if (node && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) visit(value, `${path}/${key}`)
    }
  }
  for (const path of files) {
    try {
      visit(JSON.parse(readFileSync(path, "utf8")), "")
    } catch {}
  }
  for (const name of keys) {
    const value = process.env[name]
    if (value && value.length >= 8) values.add(value)
  }
  cached.stamp = stamp
  cached.keys = keys
  cached.values = values
  return { keys, values }
}
// Var names scrubbed from shell env: config refs + anything whose value
// contains a known secret (key copy under another name).
const secretEnvNames = () => {
  const { keys, values } = secretInventory()
  const strip = new Set<string>()
  for (const name of keys) if (SECRET_ENV_NAME.test(name)) strip.add(name)
  if (values.size) {
    for (const [name, value] of Object.entries(process.env)) {
      if (!value || !SECRET_ENV_NAME.test(name) || strip.has(name)) continue
      for (const secret of values) {
        if (value.includes(secret)) {
          strip.add(name)
          break
        }
      }
    }
  }
  // BASH_ENV/ENV pull files into every shell — don't belong even without secrets.
  strip.add("BASH_ENV")
  strip.add("ENV")
  return [...strip]
}
const secretEnvUnsets = () => secretEnvNames().map(name => `-u ${name}`).join(" ")
// Executor cmd runs entirely via scrubbed env: printenv, globs,
// script files, env substitutions no longer see secrets.
const cleanEnvShell = (command: string) =>
  `exec /usr/bin/env ${secretEnvUnsets()} /bin/bash -c ${quoteShell(command)}`
const memberPermission = (agent, action, resources, directory) => {
  // Workers can edit the skill source, but the orchestrator directs the loop.
  if (workerLoop(action, resources)) return { effect: "deny", message: DENY_WORKER_LOOP }
  if (!isBuilderAgent(agent)) return
  if (["grep", "glob"].includes(action)) return { effect: "allow" }
  if (["read", "edit", "write"].includes(action) && (!resources.length ||
      resources.some((path) => typeof path !== "string" || envTarget(directory, path)))) {
    return { effect: "deny", message: DENY_ENV }
  }
  if (action === "context-mode") return { effect: "deny", message: DENY_MEMBER_TOOL }
  if (["read", "glob", "webfetch", "websearch"].includes(action)) return { effect: "allow" }
  if (action === "shell") {
    if (resources.some((command) => typeof command !== "string" || shellReadsEnv(directory, command)))
      return { effect: "deny", message: DENY_ENV }
    return { effect: "allow" }
  }
}
// ROLE_PERMISSION_END
const ROLE_BLOCK = /<context key="role">[\s\S]*?<\/context>/g
// Same pattern without g flag: in context hook `.test` and `.replace` touch one
// block, but a global regex's `.test` shifts lastIndex between parts.
const ROLE_BLOCK_ONE = new RegExp(ROLE_BLOCK.source)

// Role text is constant: everything volatile (run dir, date, pauses,
// model switches) goes to the last human message or the log, else
// prefix cache breaks every run. Rules — in agents/orchestrator.md.
const NOT_ESTER = "Not an Ester turn (agent ≠ auto): never end a reply with an `Ester · …` signature line, even if earlier replies in this chat have one."
const ORCHESTRATOR_NOTE = (agent?: string) => [
  "ROLE: orchestrator. Rules = agent instructions.",
  agent === LEGACY_ORCHESTRATOR_AGENT
    ? "Frame: one `subagent` call, prompt = «DIR:» plain English ≤80 tok, topic named first, never Russian; human answer in Russian, ≤4 non-blank lines incl `STATUS:`; line 1 numbers verbatim from report, line 2 decision if any, line 3 report path in backticks; if builder report has contradictory/unclear numbers or meaning: ONE precise question to builder in same sessionID before human, never guess."
    : "Frame: one `subagent` call, prompt = «DIR:» plain English ≤80 tok, topic named first, never Russian; human answer in Russian, ≤3 non-blank lines, no STATUS; line 1 numbers verbatim from report, line 2 decision if any, line 3 report path in backticks; if builder report has contradictory/unclear numbers or meaning: ONE precise question to builder in same sessionID before human, never guess.",
  ...(agent === AUTO_AGENT ? [] : [NOT_ESTER]),
].join("\n")

const BUILDER_NOTE = [
  "ROLE: executor (working model selected).",
  "Do the work within task scope: edits allowed, read/search yourself, no asking per file.",
  NOT_ESTER,
].join("\n")

const YIELD_RULE = "Project rules outrank the task; take a compliant path when possible, CONFLICT only for the part that can't be done; do the rest."
const REPORT_RULE = "Never narrate progress: no text between tool calls; reason for self only. Report is read by the orchestrator model: plain short English sentences, no abbreviations, codes or hanzi, never Russian. Write full details first to the DOC file (human-readable report file: evidence, every kept + every dropped conclusion with anchor fact file:line or number, verbatim ERR list — denials with verbatim text, failed commands with exit, test failures/timeouts/retries/model faults, deduplicated ×N — and doubts), then show it (execute tabs.open). Inline only one compact line: `ST=<done|partial|blocked>; TOPIC=<the task you did, ≤10 words>; CHK=<cmd → outcome>; F=<files>; DOC=<path of human-readable report file>; NUMBERS=<decisive numbers copied verbatim, each with what it measures, its scope and its max/denominator (e.g. S1 chat 13.0/15), ≤300 chars; omit if none>; RESULT=<plain conclusion and any decision needed, ≤300 chars>`; partial/blocked with a conflict → add `CONFLICT=<short excerpt ≤160 chars: what vs what + witness>`, full text in DOC (RESULT naming the conflict also counts). No DOUBT field inline — doubts go in DOC, a result-changing doubt goes in RESULT. `ERR=` inline only if it affects the result (ST=partial/blocked), ≤160 chars, else omit it (full ERR stays in DOC). The plugin mechanically slims overlong inline reports to this form before the orchestrator sees them; anything cut inline survives in DOC — re-read the exact DOC lines here (builder side) before any dependent edit. Write nothing else."

// One log: roles.log (or the file named in OPENCODE_ROLES_TRACE). Detail lines only
// under trace; `always` lines (failovers, migrations, denials) leave a trail without it.
const log = (line: string, always = false) => {
  const setting = process.env.OPENCODE_ROLES_TRACE
  if (!setting && !always) return
  const path = !setting || setting === "1" ? `${process.env.HOME}/.config/opencode/roles.log` : setting
  try {
    appendFileSync(path, `${new Date().toISOString()} ${line}\n`)
  } catch {}
}
// Raw provider error as one log line, so a fallback/pause/refusal in roles.log says WHY
// (provider error text, not only the derived cause). Newlines flattened, capped.
const rawErrorText = (error: unknown) => {
  const e = (error ?? {}) as { message?: unknown; type?: unknown; status?: unknown }
  const parts = [
    e.type !== undefined ? `type=${String(e.type)}` : "",
    e.status !== undefined ? `status=${String(e.status)}` : "",
    typeof e.message === "string" && e.message ? e.message : String(e.message ?? error ?? ""),
  ]
  return parts.filter(Boolean).join(" ").replace(/[\r\n]+/g, " ").slice(0, 1000)
}
const logMemberDenial = (tool: string, agent: string, session: string, input: unknown) => {
  const safe = (value: string) => value.replace(/[^a-zA-Z0-9_.:-]/g, "_")
  const keys = input && typeof input === "object" ? Object.keys(input).sort().map(safe).join(",") : ""
  log(`deny tool=${safe(tool)} agent=${safe(agent)} session=${safe(session)} argsKeys=${keys}`, true)
}
// Title from the human task: first 3 words without punctuation, ≤28 chars, capital first letter.
const taskTitle = (task: string | undefined) => {
  const words = (task ?? "").split(/\s+/).map(word => word.replace(/[^\p{L}\p{N}]+/gu, "")).filter(Boolean).slice(0, 3)
  while (words.length > 1 && words.join(" ").length > 28) words.pop()
  const title = words.join(" ").slice(0, 28)
  return title ? title[0].toUpperCase() + title.slice(1) : "Task"
}

const modelByRoute = new Map(MODEL_TABLE.models.flatMap(model => model.routes.map(route => [route.id, model] as const)))
// Reasoning variant = model property from catalog; no field → default variant.
const modelRef = (key: string): Model & { variant?: string } => {
  const slash = key.indexOf("/")
  const providerID = key.slice(0, slash)
  const id = key.slice(slash + 1)
  const variant = (modelByRoute.get(key) as { variant?: string } | undefined)?.variant
  return variant ? { providerID, id, variant } : { providerID, id }
}
// Builder chain = the Settings → Roles builder slots in numeric order (the rows
// the human set), nothing added, no model moved (muse-spark sits where the human
// placed it). The chain ends at the highest configured slot (hard-rules #17).
// Mode decides slot 1: live runs take slot 1..last (slot 1 = the openai row,
// used when usable/free; paused/unusable → next slot, the usual
// pause/fallback path). Isolated runner/measure runs take slot 2..last only:
// the runner sets
// OPENCODE_ROLES_TIER_PIN and never copies the openai sign-in
// (runner/run.py AUTH_NOT_COPIED), so slot 1 is unreachable there — and the
// measure-arm holder configs carry no builder-1 row anyway. No slot in the
// mode's range configured, or none usable → explicit refusal error, no hidden
// fallback to the table. No tiers, no spares.
const isolatedRun = () =>
  "OPENCODE_ROLES_TIER_PIN" in process.env || process.env.OPENCODE_ROLES_RUNNER_SANDBOX === "1"
let lastConfiguredSlot = 9
const slotRange = () => `${isolatedRun() ? 2 : 1}-${lastConfiguredSlot}`
let builderRoutes: string[] = []
// Settings → Roles override: config agents `builder-1..N` (opencode.json `agents`,
// mode subagent, not hidden) show up there as rows; slot N with a model = position N.
// Slots are model holders only: a call naming one runs `builder` (LEGACY_BUILDER).
const BUILDER_SLOT = /^builder-(\d+)$/
// Model holders of the Roles page: rows that only carry a model choice, never run as agents.
const HOLDER_AGENTS = new Set(["gate-classifier", "orchestrator-model", "orchestrator", "gatekeeper", "attention", "response", "depth", "judge"]) // rolesnames: Ester rows + old ids (read-compat)
const DENY_HOLDER = (agent: string) => `subagent: ${agent} is a settings row (model holder), not an agent; use builder`
// The host appends "- <agent>: <description>" for every subagent to the tool description (and may list agents in
// system text). Slots and holders are not callable roles → their entries never reach a model. No such entry =
// text returned as is (same bytes).
const HIDDEN_AGENT_ENTRY = /^- (?:builder-\d+|gate-classifier|orchestrator-model|orchestrator|gatekeeper|attention|response|depth|judge):[^\n]*(?:\n(?!- |\n)[^\n]*)*(?:\n|$)/gm
const stripHiddenAgents = (text: string) => {
  const lean = text.replace(HIDDEN_AGENT_ENTRY, "")
  // A removed last entry leaves the previous line's newline behind.
  return lean !== text && !text.endsWith("\n") && lean.endsWith("\n") ? lean.slice(0, -1) : lean
}
const slotRoutes = (agents: readonly { id: string; model?: { providerID: string; id: string } | string }[]) => {
  const firstSlot = isolatedRun() ? 2 : 1
  // hard-rules #17: the ceiling is the highest configured slot, not a hard-coded 9;
  // a builder-N beyond it cannot exist by construction. Slots inside the range
  // without a model are dropped loudly (logged), never silently.
  const configured = agents.flatMap(agent => {
    const slot = BUILDER_SLOT.exec(agent.id)
    return slot && agent.model ? [Number(slot[1])] : []
  })
  const lastSlot = configured.length ? Math.max(...configured) : 0
  if (configured.length) lastConfiguredSlot = lastSlot
  for (const agent of agents) {
    const slot = BUILDER_SLOT.exec(agent.id)
    if (slot && Number(slot[1]) >= firstSlot && Number(slot[1]) <= lastSlot && !agent.model) {
      try { log(`slotRoutes: builder-${slot[1]} configured without a model, dropped`) } catch {}
    }
  }
  const slots = agents.flatMap(agent => {
    const slot = BUILDER_SLOT.exec(agent.id)
    const n = slot ? Number(slot[1]) : NaN
    if (!slot || n < firstSlot || n > lastSlot || !agent.model) return []
    const route = typeof agent.model === "string" ? agent.model : `${agent.model.providerID}/${agent.model.id}`
    return route.includes("/") ? [[n, route] as const] : []
  }).sort((a, b) => a[0] - b[0]).map(([, route]) => route)
  return [...new Set(slots)]
}
type Model = { providerID: string; id: string }
type SessionModel = { model: string; agent: string; quota: string; acquired: number; launch?: string }
const modelKey = (model: Model) => `${model.providerID}/${model.id}`
const quotaKey = (model: string) => {
  const known = modelByRoute.get(model)
  // Slot model outside the table: nothing says which limits it shares → its provider is the group,
  // so a limit or expired sign-in pauses the whole subscription, not one model.
  if (!known) return `quota:${model.slice(0, model.indexOf("/"))}`
  const group = known.routes.find(route => route.id === model)?.quotaGroup
  return !group || group === "self" ? model : `quota:${group}`
}
const localTime = (until: number) => {
  const date = new Date(until)
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
}
type Pause = { model: string; until: number; cause?: string }
const pauseName = (key: string) => key.replace(/^quota:/, "")
const pauseLabel = (pause: Pause) => `${pauseName(pause.model)}${pause.cause ? `, ${pause.cause}` : ""}`
const pauseFor = (model: string, pauses: ReadonlyMap<string, Pause>, quotaGroup = quotaKey(model)) => {
  const own = pauses.get(model), quota = pauses.get(quotaGroup)
  return !own || (quota && quota.until > own.until) ? quota : own
}
// model_launches rows live 24h.
const LAUNCH_TTL = 86_400_000
const MODEL_CHANGE_LIMIT = 10
const fallbackState = () => {
  const directory = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode", "roles")
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const db = new Database(join(directory, "models.sqlite"))
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    -- session_model and revision remain in old DBs, no longer used.
    CREATE TABLE IF NOT EXISTS session_last (
      session TEXT PRIMARY KEY, model TEXT NOT NULL, agent TEXT NOT NULL, quota TEXT, variant TEXT
    );
    CREATE TABLE IF NOT EXISTS cooldown (model TEXT PRIMARY KEY, until INTEGER NOT NULL);
    -- Why a pause was set, when it has to reach the human (expired sign-in). Separate table: cooldown is shared
    -- with model-probe.ts and runner/run.py, which insert two-column rows.
    CREATE TABLE IF NOT EXISTS pause_cause (model TEXT PRIMARY KEY, cause TEXT NOT NULL);
    -- author_models no longer used: old DBs already have the table, no new rows written
    CREATE TABLE IF NOT EXISTS author_models (
      root TEXT NOT NULL, model TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (root, model)
    );
    CREATE TABLE IF NOT EXISTS model_launches (
      session TEXT PRIMARY KEY, parent TEXT NOT NULL, model TEXT NOT NULL,
      updated INTEGER NOT NULL, until INTEGER NOT NULL,
      generation TEXT NOT NULL DEFAULT '', replacement TEXT,
      injected INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS injected_pauses (
      parent TEXT PRIMARY KEY, line TEXT, updated INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS model_launches_parent ON model_launches(parent, updated);
  `)
  db.transaction(() => {
    const columns = new Set((db.query("PRAGMA table_info(model_launches)").all() as { name: string }[]).map(row => row.name))
    if (!columns.has("generation")) db.exec("ALTER TABLE model_launches ADD COLUMN generation TEXT NOT NULL DEFAULT ''")
    if (!columns.has("replacement")) db.exec("ALTER TABLE model_launches ADD COLUMN replacement TEXT")
    if (!columns.has("injected")) db.exec("ALTER TABLE model_launches ADD COLUMN injected INTEGER NOT NULL DEFAULT 0")
    const last = new Set((db.query("PRAGMA table_info(session_last)").all() as { name: string }[]).map(row => row.name))
    if (!last.has("quota")) db.exec("ALTER TABLE session_last ADD COLUMN quota TEXT")
    if (!last.has("variant")) db.exec("ALTER TABLE session_last ADD COLUMN variant TEXT")
  }).immediate()
  const pruneLaunches = (now: number) => db.query("DELETE FROM model_launches WHERE until <= ?").run(now)
  pruneLaunches(Date.now())
  try { db.query("UPDATE model_launches SET injected = 1 WHERE replacement IS NOT NULL AND replacement <> model").run() } catch {}
  const api = {
    cool: (model: string, ms: number, cause?: string) => {
      // A cause belongs to one pause: gone once that pause has ended (the probe deletes the cooldown row).
      db.query("DELETE FROM pause_cause WHERE model = ? AND NOT EXISTS (SELECT 1 FROM cooldown WHERE model = ? AND until > ?)")
        .run(model, model, Date.now())
      db.query(`
        INSERT INTO cooldown VALUES (?, ?) ON CONFLICT(model) DO UPDATE SET until = max(until, excluded.until)
      `).run(model, Date.now() + ms)
      if (cause) db.query("INSERT INTO pause_cause VALUES (?, ?) ON CONFLICT(model) DO UPDATE SET cause = excluded.cause").run(model, cause)
    },
    last: (session: string) => db.query("SELECT model, agent, quota, variant FROM session_last WHERE session = ?")
      .get(session) as { model: string; agent: string; quota: string | null; variant: string | null } | null,
    remember: (session: string, model: string, agent: string, quota: string, variant?: string) => db.query(`
      INSERT INTO session_last (session, model, agent, quota, variant) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session) DO UPDATE SET model = excluded.model, agent = excluded.agent,
        quota = excluded.quota, variant = excluded.variant
    `).run(session, model, agent, quota, variant ?? null),
    launchFor: (session: string, parent: string) => db.query(`
      SELECT model, replacement, generation FROM model_launches
      WHERE session = ? AND parent = ? AND replacement IS NOT NULL AND until > ?
    `).get(session, parent, Date.now()) as { model: string; replacement: string; generation: string } | null,
    clearLaunch: (session: string) => db.query("DELETE FROM model_launches WHERE session = ?").run(session),
    recordLaunch: (session: string, parent: string, model: string) => {
      const now = Date.now()
      const generation = randomUUID()
      pruneLaunches(now)
      db.query(`
        INSERT INTO model_launches (session, parent, model, updated, until, generation, replacement)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session) DO UPDATE SET parent = excluded.parent, model = excluded.model,
          updated = excluded.updated, until = excluded.until, generation = excluded.generation, replacement = excluded.replacement
      `).run(session, parent, model, now, now + LAUNCH_TTL, generation, model)
      return generation
    },
    recordSwitch: (session: string, generation: string, next: string) =>
      db.query("UPDATE model_launches SET replacement = ?, updated = ?, injected = 0 WHERE session = ? AND generation = ?")
        .run(next, Date.now(), session, generation),
    changesFor: (parent: string) => {
      pruneLaunches(Date.now())
      return db.query(`
        SELECT session, model, replacement FROM model_launches
        WHERE parent = ? AND replacement <> model AND injected = 0
        ORDER BY updated DESC, rowid DESC LIMIT ?
      `).all(parent, MODEL_CHANGE_LIMIT) as { session: string; model: string; replacement: string }[]
    },
    consumeChange: (session: string) => {
      db.query("UPDATE model_launches SET replacement = model WHERE session = ?").run(session)
    },
    markShown: (session: string) =>
      db.query("UPDATE model_launches SET injected = 1 WHERE session = ?").run(session),
    lastPause: (parent: string) => {
      const row = db.query("SELECT line FROM injected_pauses WHERE parent = ?").get(parent) as { line: string | null } | null
      return row ? row.line ?? undefined : undefined
    },
    rememberPause: (parent: string, line: string | null) => {
      db.query(`
        INSERT INTO injected_pauses (parent, line, updated) VALUES (?, ?, ?)
        ON CONFLICT(parent) DO UPDATE SET line = excluded.line, updated = excluded.updated
      `).run(parent, line, Date.now())
    },
    pauses: () => {
      db.query("DELETE FROM cooldown WHERE until <= ?").run(Date.now())
      db.query("DELETE FROM pause_cause WHERE model NOT IN (SELECT model FROM cooldown)").run()
      const rows = db.query("SELECT c.model, c.until, p.cause FROM cooldown c LEFT JOIN pause_cause p ON p.model = c.model")
        .all() as { model: string; until: number; cause: string | null }[]
      return new Map(rows.map(row => [row.model, { model: row.model, until: row.until, ...(row.cause ? { cause: row.cause } : {}) }]))
    },
    close: () => {
      db.close()
    },
  }
  const fallback = { last: undefined, launchFor: undefined, changesFor: [], consumeChange: () => {}, markShown: () => {}, lastPause: () => undefined, rememberPause: () => {}, pauses: new Map<string, Pause>() }
  return new Proxy(api, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver)
      if (typeof value !== "function") return value
      return (...args: unknown[]) => {
        try { return value(...args) }
        catch (error) {
          const code = (error as { code?: string })?.code
          if (code !== "SQLITE_BUSY" && code !== "BUSY") throw error
          log(`roles database busy during ${String(key)}; using degraded state`, true)
          return fallback[key as keyof typeof fallback]
        }
      }
    },
  }) as typeof api
}

type Failure = { status?: number; type: string; message: string; retryAfterMs?: number; response?: { body?: unknown } }
const unavailable = (error: Failure) =>
  error.type === "provider.no-route" && /^Model unavailable\b/i.test(error.message)
const chatgptQuotaFailure = (error: Failure) =>
  error.type === "provider.chatgpt-limit" || error.type === "provider.chatgpt-workspace-limit"
// Expired or revoked sign-in: the whole subscription is out until the human reconnects → group pause until the
// next probe slot, like a limit. The pause carries its cause so the human sees what to fix.
const authFailure = (error: Failure) =>
  error.status === 401 || error.type === "provider.auth" || /sign-in has expired|was revoked|connect again/i.test(error.message ?? "")
const pauseCause = (error: Failure, model: string) => authFailure(error) ? `sign-in expired: ${model.split("/")[0]}` : undefined
// Subscription period limit (e.g. "OpenCode Go weekly usage limit reached"): the group is out for long, whatever the status code.
const periodLimit = (error: Failure) => /\b(?:weekly|monthly|daily) usage limit reached/i.test(error.message ?? "")
const quotaFailure = (error: Failure) =>
  chatgptQuotaFailure(error) || authFailure(error) || periodLimit(error) || error.status === 429 || error.type === "provider.free-limit"
// Provider rate limit ≠ quota: one model is throttled for seconds while the other models of the list stay usable.
// opencode-go reports it as provider.rate-limit, message "rate_limit_error: Rate limit exceeded", and keeps
// the 429 + retry-after only inside response.body (no top-level status) — that shape used to match nothing
// and returned a 0 ms cooldown, so the retry hook never switched off the throttled model.
const bodyText = (error: Failure) => {
  const body = error.response?.body
  if (typeof body === "string") return body
  if (!body || typeof body !== "object") return ""
  try { return JSON.stringify(body) } catch { return "" }
}
const RATE_LIMIT_TEXT = /rate[-_ ]?limit(?:ed|_error)?|too many requests/i
const rateLimitFailure = (error: Failure) => {
  if (error.type === "provider.rate-limit") return true
  const text = `${error.message ?? ""} ${bodyText(error)}`
  return RATE_LIMIT_TEXT.test(text) || (!error.status && /(?:^|\D)429(?:\D|$)/.test(text))
}
// A bare top-level 429 keeps the old group meaning (a provider answers a whole quota group that way);
// only the explicit rate-limit kind (or a status-free 429 in the body) is a transient per-model throttle.
const transientRateLimit = (error: Failure) =>
  rateLimitFailure(error) && (error.type === "provider.rate-limit" || error.status !== 429)
// Only an explicit group marker in the body widens a rate-limit pause to the whole quota group.
const rateLimitGroup = (error: Failure) =>
  /quota[-_ ]?group|account[-_ ]?wide|workspace[-_ ]?wide/i.test(bodyText(error))
const groupPause = (error: Failure) => transientRateLimit(error) ? rateLimitGroup(error) : quotaFailure(error)
const RETRY_AFTER = /retry[-_ ]?after"?\s*[:=]\s*"?(\d+(?:\.\d+)?)\s*(ms|s)?"?/i
const retryAfterFrom = (error: Failure) => {
  if (typeof error.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0)
    return error.retryAfterMs
  const match = RETRY_AFTER.exec(bodyText(error))
  if (!match) return
  const value = Number(match[1])
  if (!Number.isFinite(value)) return
  return /ms/i.test(match[2] ?? "") ? value : value * 1000
}
// Short pause: retry-after when parseable, else 60 s; never the 4h probe slot (not a quota).
const rateLimitCooldown = (error: Failure) => {
  const delay = retryAfterFrom(error) ?? 60_000
  // Long retry-after (a provider throttle above 60 s) aligns to the next probe slot,
  // so all models are re-checked together; short pauses stay as they are.
  if (delay > 60_000) return untilNextProbe()
  return Math.min(3_600_000, Math.max(1_000, delay))
}
const pauseKey = (error: Failure, current: SessionModel) => groupPause(error) ? current.quota : current.model
// A model found unavailable in live work stays out until the next availability check (plugins/model-probe.ts:
// 00:00, 04:00, 08:00, 12:00, 16:00, 20:00 UTC), which re-tests it and lifts the pause if it answers.
const PROBE_HOURS = 4
const untilNextProbe = (now = Date.now()) => {
  const slotMs = PROBE_HOURS * 3_600_000
  return Math.max(60_000, slotMs - now % slotMs)
}
const cooldownFor = (error: Failure) => {
  if (chatgptQuotaFailure(error) || authFailure(error) || periodLimit(error) || error.type === "provider.free-limit" || unavailable(error))
    return untilNextProbe()
  // Transient per-model throttle: short pause (retry-after if given, else 60 s), not the 4h probe slot.
  if (transientRateLimit(error)) return rateLimitCooldown(error)
  if (quotaFailure(error)) {
    const delay = retryAfterFrom(error)
    // Long pauses (provider retry-after above 60 s) align to the next probe slot so all models
    // are re-checked together; short 60 s pauses stay as they are.
    if (typeof delay === "number" && Number.isFinite(delay) && delay > 60_000) return untilNextProbe()
    return typeof delay === "number" && Number.isFinite(delay) ? Math.min(3_600_000, Math.max(60_000, delay)) : 60_000
  }
  if (unavailable(error)) return 60_000
  if (error.type === "provider.transport" && /timed out waiting for response headers/i.test(error.message)) return 60_000
  return 0
}

// The host sends a child's last reply to the parent as `<background-result kind="subagent">` every time the child
// finishes — also when the blocking `subagent` call already returned that same reply as its tool result. The model
// then reads (and pays for) the report twice. Same text already present in an earlier non-user message → the notice
// is cut to a stub. Stateless: decided from the messages alone, so every request of the session gets the same bytes.
// n-slim: builder machine reports reach the orchestrator once, compact. Fields out:
// ST/TOPIC/CHK/F/DOC/NUMBERS/RESULT (NUMBERS, RESULT ≤300 chars, cut at a separator), short CONFLICT excerpt
// (full text in the builder DOC file), ERR only when ST != done (it then affects the
// result; full verbatim ERR lives in DOC), DOUBT dropped inline (DOC). Anything that
// is not an ST= machine report (prose final of a general agent) passes through unchanged.
const SLIM_MARKER = /(?:^|[\s;])(ST|TOPIC|CHK|F|DOC|NUMBERS|RESULT|CONFLICT|DOUBT|ERR)=/g
const capField = (value: string, max: number) => {
  if (value.length <= max) return value
  const head = value.slice(0, max)
  const at = Math.max(head.lastIndexOf("; "), head.lastIndexOf(", "), head.lastIndexOf(" | "))
  return (at > max / 2 ? head.slice(0, at) : head).trim()
}
export const slimReport = (text: string): string => {
  if (typeof text !== "string" || !/(?:^|[\s;])ST=/.test(text)) return text
  const flat = text.replace(/\s*\n\s*/g, " ").trim()
  const fields = new Map<string, string>()
  const hits = [...flat.matchAll(SLIM_MARKER)]
  for (let i = 0; i < hits.length; i++) {
    const name = hits[i][1]
    if (fields.has(name)) continue
    const from = hits[i].index + hits[i][0].length
    const to = i + 1 < hits.length ? hits[i + 1].index : flat.length
    fields.set(name, flat.slice(from, to).replace(/[\s;]+$/u, "").trim())
  }
  if (!fields.has("ST")) return text
  const out: string[] = []
  for (const name of ["ST", "TOPIC", "CHK", "F", "DOC"] as const)
    if (fields.has(name)) out.push(`${name}=${fields.get(name)}`)
  // 2026-12-15 human decision: plain-language reports; the old 120-char RESULT cap cut numbers mid-list
  // ("S0 5/5, S1 15/15" → "5/15"), so decisive numbers get their own verbatim field and a 300-char room
  if (fields.has("NUMBERS")) out.push(`NUMBERS=${capField(fields.get("NUMBERS")!, 300)}`)
  if (fields.has("RESULT")) out.push(`RESULT=${capField(fields.get("RESULT")!, 300)}`)
  if (fields.has("CONFLICT")) out.push(`CONFLICT=${capField(fields.get("CONFLICT")!, 160)}`)
  const err = fields.get("ERR")
  if (fields.get("ST") !== "done" && err && err !== "none") out.push(`ERR=${capField(err, 160)}`)
  return out.join("; ")
}

const BACKGROUND_REPORT = /<background-result kind="subagent" sessionID="([^"]+)" state="completed"([^>]*)>\n?([\s\S]*?)\n?<\/background-result>/g
const strings = (value: unknown, out: string[] = []): string[] => {
  if (typeof value === "string") out.push(value)
  else if (Array.isArray(value)) for (const item of value) strings(item, out)
  else if (value && typeof value === "object") for (const item of Object.values(value)) strings(item, out)
  return out
}
export const dedupeReports = (messages: unknown) => {
  if (!Array.isArray(messages)) return 0
  let cut = 0
  const earlier: string[] = []
  for (const message of messages as { role?: string; content?: unknown }[]) {
    if (message?.role !== "user") {
      strings(message?.content, earlier)
      continue
    }
    const rewrite = (text: string) => text.replace(BACKGROUND_REPORT, (whole, id: string, rest: string, body: string) => {
      const report = body.trim()
      if (report.length < 20) return whole
      // n-slim: the tool result above carries the slimmed report, so "already delivered"
      // matches the slim form too — else the full text would re-enter here and be paid twice.
      if (earlier.some(text => text.includes(`sessionID: ${id}`) && (text.includes(report) || text.includes(slimReport(report))))) {
        cut++
        return `<background-result kind="subagent" sessionID="${id}" state="completed"${rest}>same report as the subagent tool result above</background-result>`
      }
      // No blocking tool result in this context (detached run): slim the only copy instead of keeping it verbatim.
      const slim = slimReport(report)
      if (slim === report) return whole
      cut++
      return `<background-result kind="subagent" sessionID="${id}" state="completed"${rest}>${slim}</background-result>`
    })
    if (typeof message.content === "string") message.content = rewrite(message.content)
    else if (Array.isArray(message.content)) for (const part of message.content as { type?: string; text?: unknown }[])
      if (part?.type === "text" && typeof part.text === "string") part.text = rewrite(part.text)
  }
  return cut
}

const clip = (text: string, maxLines: number, maxChars: number) => {
  const lines = text.split("\n")
  if (lines.length <= maxLines && text.length <= maxChars) return
  const notice = (shown: number) =>
    `…[cut by roles plugin: ${shown} of ${lines.length} lines shown. Need details → ask builder for the specific fragment]`
  // Reserve room for the final marker line, incl. its newline.
  const allowance = maxChars - notice(maxLines).length - 1
  const prefix = text.slice(0, allowance).split("\n", maxLines - 1).join("\n").replace(/[\r\n\uD800-\uDBFF]+$/u, "")
  return { prefix, notice: notice(prefix ? prefix.split("\n").length : 0) }
}

const clippedText = (cut: NonNullable<ReturnType<typeof clip>>) => cut.prefix ? `${cut.prefix}\n${cut.notice}` : cut.notice

export default Plugin.define({
  id: "roles",
  async setup(ctx) {
    // Old unit harness supports role hooks only.
    let state: ReturnType<typeof fallbackState> | undefined
    if (ctx.model && ctx.event) {
      try {
        state = fallbackState()
      } catch (error) {
        state = undefined
        log(`roles state database unavailable; model limits degraded: ${String(error)}`, true)
      }
    }
    const controller = new AbortController()
    const active = new Map<string, SessionModel>()
    const injectedModelChanges = new Set<string>()
    const availableModels = async () => {
      // Same call refreshes the slot list: a Roles page change applies to the next pick, no restart.
      try {
        if (ctx.agent?.list) {
          const listed = await ctx.agent.list() as unknown
          builderRoutes = slotRoutes(Array.isArray(listed) ? listed : (listed as { data?: [] }).data ?? [])
        }
      } catch {
        // Agent list unavailable → keep the current list.
      }
      const { data } = await ctx.model.list()
      return new Set(data.filter(model => model.enabled).map(modelKey))
    }
    const waitHint = (until?: number) => until === undefined ? "" : `; nearest pause until ${localTime(until)}`
    const usableRoute = (catalog: ReadonlySet<string>, pauses: ReadonlyMap<string, Pause>) =>
      builderRoutes.find(route => catalog.has(route) && !pauseFor(route, pauses))
    const nearestPause = (catalog: ReadonlySet<string>, pauses: ReadonlyMap<string, Pause>) => {
      const until = Math.min(...builderRoutes.filter(route => catalog.has(route)).map(route =>
        pauseFor(route, pauses)?.until ?? Infinity))
      return Number.isFinite(until) ? until : undefined
    }
    // Explicit error when nothing in the chain is usable: every chain model with its reason.
    // No chain at all (no Roles slot in the mode's range with a model) is its own clear
    // error — no table fallback. Isolated runs exclude slot 1 (no openai sign-in copy).
    const refusal = (catalog: ReadonlySet<string>) => {
      if (!builderRoutes.length) {
        const range = slotRange()
        return `No free model for builder: no Roles builder slots ${range} configured${isolatedRun() ? " (isolated run: slot 1 excluded)" : ""}. Set a model on builder-${range} in Settings → Roles.`
      }
      const pauses = state?.pauses() ?? new Map<string, Pause>()
      const parts = builderRoutes.map(model => {
        const paused = pauseFor(model, pauses)
        if (paused) return `${model}: paused${paused.model !== model || paused.cause ? ` (${pauseLabel(paused)})` : ""} until ${localTime(paused.until)}`
        return `${model}: ${catalog.has(model) ? "not selected" : "unavailable"}`
      })
      return `No free model for builder: ${parts.join("; ")}. ` +
        `All builder models paused or unavailable${waitHint(nearestPause(catalog, pauses))}`
    }
    const pauseLine = (catalog: ReadonlySet<string>) => {
      const pauses = state?.pauses()
      if (!pauses?.size) return
      const paused = [...new Set(builderRoutes.map(route => pauseFor(route, pauses)).filter(pause => pause !== undefined))]
      if (!paused.length) return
      const next = usableRoute(catalog, pauses)
      return `Pauses: ${paused.map(pause => `(${pauseLabel(pause)}) until ${localTime(pause.until)}`).join(", ")}` +
        (next ? ` → builder on ${next}` : ` → no builder model available${waitHint(nearestPause(catalog, pauses))}`)
    }
    // c25 gatekeeper: "is this route on pause" for the classifier chain and the role models.
    ;(globalThis as { __harnessRoutePaused?: (route: string, quotaGroup?: string) => boolean }).__harnessRoutePaused = (route, quotaGroup) => {
      if (!state) return false
      const pause = pauseFor(route, state.pauses(), quotaGroup ? `quota:${quotaGroup}` : quotaKey(route))
      return Boolean(pause && pause.until > Date.now())
    }
    if (state) {
      const monitor = (async () => {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          if (!/^session\.execution\.(?:succeeded|failed|interrupted|cancelled|canceled)$/.test(event.type)) continue
          const { sessionID, error } = event.data as { sessionID: string; error?: Failure }
          const current = active.get(sessionID)
          if (!current || current.acquired > event.created) continue
          const ms = error ? cooldownFor(error) : 0
          if (error && ms) {
            const key = pauseKey(error, current)
            state.cool(key, ms, pauseCause(error, current.model))
            log(`model pause session=${sessionID} agent=${current.agent} model=${current.model} key=${key} ms=${ms} error="${rawErrorText(error)}"`, true)
          }
          active.delete(sessionID)
        }
      })().catch(() => { if (!controller.signal.aborted) log("model event monitor failed") })
      await ctx.session.hook("retry", async event => {
        const key = modelKey(event.model)
        const ms = cooldownFor(event.error)
        const current = active.get(event.sessionID)
        if (!ms || current?.model !== key || current.agent !== event.agent || !isBuilderAgent(event.agent)) return
        event.decision = { retry: false }
        state.cool(pauseKey(event.error, current), ms, pauseCause(event.error, key))
        const catalog = await availableModels().catch(() => new Set<string>())
        if (active.get(event.sessionID) !== current) return
        const reason = () => `${event.error.message}. ${refusal(catalog)}`
        // Live session on pause/limit doesn't fail: re-pick the first usable model from the top.
        const next = usableRoute(catalog, state.pauses())
        // Throwing from retry surfaces the actionable error in the child's background result.
        if (!next) {
          active.delete(event.sessionID) // don't extend an accounted failure's pause on the terminal event
          log(`model refusal session=${event.sessionID} agent=${event.agent} from=${key} error="${rawErrorText(event.error)}" reason="${reason()}"`, true)
          throw new Error(reason())
        }
        const want = modelRef(next)
        const acquired = Date.now()
        try {
          await ctx.session.switchModel({ sessionID: event.sessionID, model: want })
        } catch (error) {
          if (active.get(event.sessionID) === current) active.delete(event.sessionID)
          log(`model switch failed session=${event.sessionID} agent=${event.agent} from=${key} to=${next} error="${rawErrorText(event.error)}" switchError="${rawErrorText(error)}"`, true)
          throw new Error(`${reason()}. Failed to switch model: ${String(error)}`)
        }
        if (active.get(event.sessionID) !== current) return
        const quota = quotaKey(next)
        active.set(event.sessionID, { ...current, model: next, quota, acquired })
        state.remember(event.sessionID, next, event.agent, quota, want.variant)
        if (current.launch) state.recordSwitch(event.sessionID, current.launch, next)
        event.decision = { retry: true, delay: 0 }
        log(`model fallback session=${event.sessionID} agent=${event.agent} from=${key} to=${next} error="${rawErrorText(event.error)}"`, true)
      })
      controller.signal.addEventListener("abort", () => { void monitor.finally(() => state.close()) }, { once: true })
    }
    const agents = new Map<string, string>()
    const sessionActivity = new Map<string, string>()
    // Separate leases per plugin instance avoid one server/project erasing another.
    const workerDir = join(ctx.location.directory, "loop", ".workers")
    const workerPath = join(workerDir, `${process.pid}-${randomUUID()}.json`)
    const workers = new Set<string>()
    const writeWorkers = () => {
      try {
        if (!workers.size) { rmSync(workerPath, { force: true }); return }
        if (!existsSync(join(ctx.location.directory, "loop"))) return
        mkdirSync(workerDir, { recursive: true })
        const tmp = `${workerPath}.tmp`
        writeFileSync(tmp, JSON.stringify({ pid: process.pid, updated: Date.now() / 1000, count: workers.size }), { mode: 0o600 })
        renameSync(tmp, workerPath)
      } catch (error) { log(`worker status write failed: ${String(error)}`) }
    }
    const workerTimer = setInterval(writeWorkers, 20_000)
    workerTimer.unref?.()
    controller.signal.addEventListener("abort", () => {
      clearInterval(workerTimer)
      workers.clear()
      writeWorkers()
    }, { once: true })
    const roleEntries = new Map<string, { value: string | undefined; pending: Promise<void> }>()
    if (ctx.event) void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          if (event.type !== "session.status") continue
          const data = event.data as { sessionID?: string; status?: { type?: string } }
          if (!data.sessionID || !data.status?.type) continue
          const id = data.sessionID
          const status = data.status.type
          sessionActivity.set(id, status)
          if (status === "idle") {
            workers.delete(id)
          } else {
            const info = await ctx.session.get({ sessionID: id as Parameters<typeof ctx.session.get>[0]["sessionID"] }).catch(() => undefined) as
              { parentID?: string; location?: { directory?: string } } | undefined
            if (info?.parentID && (!info.location?.directory || resolve(info.location.directory) === resolve(ctx.location.directory)))
              workers.add(id)
          }
          writeWorkers()
        }
      } catch {}
    })()

    type SessionID = Parameters<typeof ctx.session.get>[0]["sessionID"]
    const childModel = async (sessionID: SessionID, parentID: SessionID) => {
      const child = await ctx.session.get({ sessionID }).catch(() => undefined)
      if (child?.parentID !== parentID || !child.model) return
      const key = (child.agent && isBuilderAgent(child.agent) && state?.launchFor(sessionID, parentID)?.model) || modelKey(child.model)
      if (/^[\w.-]+\/[\w./:-]+$/.test(key)) return key
    }
    const currentAgent = async (sessionID: SessionID, agent?: string) => {
      if (agent === undefined) {
        try {
          agent = (await ctx.session.get({ sessionID })).agent
        } catch {
          return
        }
      }
      if (agent !== undefined && agents.get(sessionID) !== agent) {
        agents.set(sessionID, agent)
        log(`agent session=${sessionID} agent=${agent}`)
      }
      return agent
    }

    // `subagent` = plugin override of the built-in, always blocking.
    const ORCHESTRATOR_TOOLS = new Set(["subagent", "subagent_log", "question", "read", "write", "loop"])
    // n-open: the loop (skill `loop`) is driven by the one who delegates. Workers may only look.
    const LOOP_DIRECTOR = new Set(["brief", "rules", "status", "init", "setup", "new", "stop", "go", "note", "health", "lock"])
    const runLoop = async (raw: unknown, context: { sessionID: string; agent?: string }) => {
      const { cmd, text } = (raw ?? {}) as { cmd?: string; text?: string }
      if (!cmd || !LOOP_DIRECTOR.has(cmd)) throw new Error(`loop: cmd = ${[...LOOP_DIRECTOR].join("|")}`)
      const caller = await currentAgent(context.sessionID as SessionID, context.agent)
      if (!isOrchestratorAgent(caller)) throw new Error(DENY_WORKER_LOOP)
      if (cmd === "health" && text !== "start" && text !== "end") throw new Error("loop health: text must be start or end")
      const script = join(process.env.OPENCODE_CONFIG_DIR ?? join(homedir(), ".config", "opencode"), "skills", "loop", "loop.py")
      if (!existsSync(script)) throw new Error("loop: skill `loop` is not installed")
      const location = (await ctx.session.get({ sessionID: context.sessionID as SessionID }).catch(() => undefined) as { location?: { directory?: string } } | undefined)?.location
      const root = location?.directory ?? ctx.location.directory
      const words = typeof text === "string" && text.trim() ? [text.trim()] : []
      try {
        const out = execFileSync("python3", [script, "--root", root, cmd, ...words], { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"] })
        // gate.ts: the session that starts or advances the loop directs it (loop state in its mark line)
        try { (globalThis as { __gateLoopDirected?: (sessionID: string, cmd: string, directory: string) => void }).__gateLoopDirected?.(context.sessionID, cmd, root) } catch {}
        const status = join(resolve(root), "loop", "STATUS.md")
        return { content: `${out.trim() || "(no output)"}${existsSync(status) ? `\nСтатус лупа: ${status}` : ""}` }
      } catch (error) {
        const failed = error as { stdout?: string; stderr?: string; message?: string }
        throw new Error(`loop ${cmd}: ${(failed.stderr || failed.stdout || failed.message || "failed").trim().slice(0, 600)}`)
      }
    }
    const DENY_SUBAGENT_ROLE = "subagent: closed for this role."
    const SKILLS_BLOCK = /Skills provide specialized instructions[\s\S]*?<\/available_skills>\n*/
    const WORKTREE_HINT = /^When you create a worktree outside the current working directory[^\n]*\n?/m
    type FileInput = { uri: string; [key: string]: unknown }
    type HumanTask = { text: string; files: FileInput[] }
    const taskByAdmission = new Map<string, HumanTask>()
    const activeTask = new Map<string, HumanTask>()
    // Orchestrator state reads used in the current turn (reset on each prompt).
    const stateReadsThisTurn = new Map<string, number>()
    const isFile = (part: unknown): part is FileInput =>
      !!part && typeof (part as FileInput).uri === "string"
    const lastHumanTask = (messages: unknown) => {
      if (!Array.isArray(messages)) return undefined
      for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i] as { role?: string; content?: unknown; metadata?: { rolesHuman?: string } } | undefined
        const admission = message?.metadata?.rolesHuman
        if (message?.role !== "user" || typeof admission !== "string") continue
        const snapshot = taskByAdmission.get(admission)
        if (snapshot) return snapshot
        const content = message.content
        const text = typeof content === "string" ? content : Array.isArray(content)
          ? content.filter(part => (part as { type?: string })?.type === "text").map(part => (part as { text?: string }).text ?? "").join("\n")
          : ""
        return { text, files: Array.isArray(content) ? content.filter(isFile) : [] }
      }
    }

    const roleNote = (agent: string) => isOrchestratorAgent(agent) ? ORCHESTRATOR_NOTE(agent) : BUILDER_NOTE

    // Constant orchestrator prefix: swap run dir + date for fixed
    // markers so system text doesn't change between runs.
    const STATIC_DIRECTORY = "/work/project"
    const stableSystem = (text: string, directory: string) =>
      text.split(directory).join(STATIC_DIRECTORY)
        .replace(/\/[^ \n<>]*\/oc-harness-(?:run|config|state)-[A-Za-z0-9]+/g, STATIC_DIRECTORY)
        .replace(/Today's date: [^\n]*\n?/g, "")

    const syncRole = (sessionID: SessionID, agent: string) => {
      const value: string | undefined = roleNote(agent)
      const previous = roleEntries.get(sessionID)
      if (previous && previous.value === value) return previous.pending
      const pending = (previous?.pending ?? Promise.resolve())
        .then(async () => {
          if (value === undefined) await ctx.session.instructions.entry.remove({ sessionID, key: "role" })
          else await ctx.session.instructions.entry.put({ sessionID, key: "role", value })
        })
        .catch(() => {
          if (roleEntries.get(sessionID)?.pending === pending) roleEntries.delete(sessionID)
          log(`role entry failed session=${sessionID}`)
        })
      roleEntries.set(sessionID, { value, pending })
      return pending
    }

    // Role — by agent of current request; model not involved.
    await ctx.session.hook("experimental.model.resolve", async (event) => {
      if (event.kind !== "primary") return
      if (state && isBuilderAgent(event.agent)) {
        let key = modelKey(event.model)
        const current = active.get(event.sessionID)
        if (current) {
          if (current.agent !== event.agent || current.model !== key) {
            throw new Error(`No free model for ${event.agent}: ${key} not selected for this session`)
          }
        } else {
          // Resume without prompt checked the model but didn't redirect the request.
          // Table change under a live session ≠ error: a model outside the list or a
          // paused one migrates to the first usable from the top.
          const catalog = await availableModels()
          const pauses = state.pauses()
          const usable = (model: string) => catalog.has(model) && !pauseFor(model, pauses)
          if (!builderRoutes.includes(key) || !usable(key)) {
            const target = usableRoute(catalog, pauses)
            if (!target) {
              const text = refusal(catalog)
              log(`model refusal session=${event.sessionID} agent=${event.agent} from=${key} reason="${text}"`, true)
              throw new Error(text)
            }
            const migratedFrom = key
            const reason = builderRoutes.includes(migratedFrom) ? "unusable" : "outside-chain"
            const want = modelRef(target)
            try {
              await ctx.session.switchModel({ sessionID: event.sessionID, model: want })
            } catch (error) {
              log(`model migrate failed session=${event.sessionID} agent=${event.agent} from=${migratedFrom} to=${target} reason=${reason} error="${rawErrorText(error)}"`, true)
              throw new Error(`${refusal(catalog)}. Failed to migrate: ${String(error)}`)
            }
            key = target
            log(`model migrate session=${event.sessionID} agent=${event.agent} from=${migratedFrom} to=${target} reason=${reason}`, true)
          }
          const quota = quotaKey(key)
          const child = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined)
          const launch = child?.parentID && state.launchFor(event.sessionID, child.parentID)
          active.set(event.sessionID, { model: key, agent: event.agent, quota, acquired: Date.now(),
            launch: launch && launch.replacement === key ? launch.generation : undefined })
          state.remember(event.sessionID, key, event.agent, quota, modelRef(key).variant)
        }
      }
      // primary = request kind, not a root-session marker.
      const agent = await currentAgent(event.sessionID, event.agent)
      if (agent !== undefined) await syncRole(event.sessionID, agent)
    })

    await ctx.session.hook("prompt", async (event) => {
      // New input retires the previous launch before this prompt can switch models.
      state?.clearLaunch(event.sessionID)
      log(`prompt session=${event.sessionID}`)
      const agent = await currentAgent(event.sessionID)
      if (agent !== undefined && isOrchestratorAgent(agent)) stateReadsThisTurn.delete(event.sessionID)
      if (state && agent !== undefined && isBuilderAgent(agent)) {
        const catalog = await availableModels()
        const { model, parentID } = await ctx.session.get({ sessionID: event.sessionID })
        const acquired = Date.now()
        // Every prompt re-picks: first usable from the top of the list. A model back
        // from pause (timer probe) is taken again at once.
        const next = usableRoute(catalog, state.pauses())
        if (!next) {
          const text = refusal(catalog)
          log(`model refusal session=${event.sessionID} agent=${agent} reason="${text}"`, true)
          throw new Error(text)
        }
        const want = modelRef(next)
        const current = model as (Model & { variant?: string }) | undefined
        if (!current || modelKey(current) !== next || current.variant !== want.variant) {
          await ctx.session.switchModel({ sessionID: event.sessionID, model: want })
        }
        const quota = quotaKey(next)
        // Launch recorded: a model change must reach the orchestrator
        // as one line ("model changed: …"), else unknown who did the work.
        const launch = parentID ? state.recordLaunch(event.sessionID, parentID, next) : undefined
        active.set(event.sessionID, { model: next, agent, acquired, quota, launch })
        state.remember(event.sessionID, next, agent, quota, want.variant)
      }
      if (agent !== undefined) await syncRole(event.sessionID, agent)
      // Volatile for orchestrator — only into this message, not system text.
      if (agent !== undefined && isOrchestratorAgent(agent)) {
        const admission = randomUUID()
        const files = (event.prompt.files ?? []).filter(isFile).map(({ mention, ...file }) => file)
        taskByAdmission.set(admission, { text: event.prompt.text ?? "", files })
        event.metadata = { ...event.metadata, rolesHuman: admission }
        if (taskByAdmission.size > 256) taskByAdmission.delete(taskByAdmission.keys().next().value!)
        const info: string[] = []
        try {
          const pauses = state?.pauses().size
            ? pauseLine(await availableModels().catch(() => new Set<string>())) : undefined
          const lastPause = state?.lastPause ? state.lastPause(event.sessionID) : undefined
          if (pauses && pauses !== lastPause) {
            info.push(pauses)
            state?.rememberPause?.(event.sessionID, pauses)
          } else if (!pauses && lastPause !== undefined) {
            state?.rememberPause?.(event.sessionID, null)
          }
        } catch {}
        const rawChanges = state?.changesFor(event.sessionID) ?? []
        for (const change of rawChanges) {
          const key = `${change.session}:${change.model}->${change.replacement}`
          if (injectedModelChanges.has(key)) continue
          if (sessionActivity.get(change.session) === "idle") continue
          injectedModelChanges.add(key)
          info.push(`model changed: ${change.session} ${change.model} → ${change.replacement}`)
        }
        try {
          for (const change of rawChanges) state?.markShown?.(change.session)
        } catch {}
        if (info.length) {
          const tail = info.join("\n")
          try {
            event.prompt.text = `${event.prompt.text ?? ""}\n\n${tail}`
          } catch {}
        }
      }
    })

    // First step may already build the instruction snapshot before entry is written in model.resolve.
    await ctx.session.hook("context", async (event) => {
      const agent = await currentAgent(event.sessionID, event.agent)
      const tools = (event as { tools?: Record<string, unknown> }).tools
      // Every agent, incl. the built-in primaries (build, plan): slot / holder rows out of all agent lists.
      if (tools && typeof tools === "object") for (const tool of Object.values(tools)) {
        const entry = tool as { description?: unknown } | undefined
        if (entry && typeof entry.description === "string") {
          const lean = stripHiddenAgents(entry.description)
          if (lean !== entry.description) entry.description = lean
        }
      }
      for (const part of event.system) {
        if (part.type !== "text") continue
        const lean = stripHiddenAgents(part.text)
        if (lean !== part.text) part.text = lean
      }
      if (agent === undefined) return
      if (event.agent === AUTO_AGENT && gateResponseTurn(event.sessionID)) {
        // c25 gatekeeper weak turn: no role block, no skills list. The tool list of the request is cut in ONE place,
        // plugins/gate.ts (it runs first and knows the step cap); what a weak turn may DO is the permission hook below.
        for (const part of event.system) {
          if (part.type !== "text") continue
          const text = part.text.replace(ROLE_BLOCK, "").replace(SKILLS_BLOCK, "").replace(WORKTREE_HINT, "")
          if (text !== part.text) part.text = text
        }
        return
      }
      const duplicates = dedupeReports((event as { messages?: unknown }).messages)
      if (duplicates) log(`context session=${event.sessionID} duplicate-reports-cut=${duplicates}`)
      const value = `<context key="role">\n${roleNote(agent)}\n</context>`
      if (isOrchestratorAgent(agent)) {
        // Orchestrator needs only delegation, question to human, scratch:
        // other tool schemas + skills list = constant paid prefix.
        if (tools && typeof tools === "object") {
          for (const name of Object.keys(tools)) if (!ORCHESTRATOR_TOOLS.has(name)) delete tools[name]
        }
        const task = lastHumanTask((event as { messages?: unknown }).messages)
        if (task) activeTask.set(event.sessionID, task)
        else activeTask.delete(event.sessionID)
        for (const part of event.system) {
          if (part.type !== "text") continue
          const lean = part.text.replace(SKILLS_BLOCK, "").replace(WORKTREE_HINT, "")
          if (lean !== part.text) part.text = lean
        }
        for (const part of event.system) {
          if (part.type !== "text") continue
          const text = stableSystem(part.text.replace(ROLE_BLOCK_ONE, () => value), ctx.location.directory)
          if (text !== part.text) part.text = text
        }
        return
      }
      if (isBuilderAgent(agent)) {
        if (tools) for (const name of Object.keys(tools)) {
          // builder keeps `execute` only to show its report to the human (SHOW_REPORT, screened in execute.before)
          if (name === "grep" || CONTEXT_TOOL.test(name)) delete tools[name]
        }
      }
      for (const part of event.system) {
        if (part.type !== "text" || !ROLE_BLOCK_ONE.test(part.text)) continue
        if (!part.text.includes(value)) part.text = part.text.replace(ROLE_BLOCK_ONE, () => value)
        return
      }
      event.system.push({ type: "text", text: value })
    })

    // Task statement for executor is inserted by plugin: orchestrator doesn't rewrite it (output ×5).
    const injectTask = (sessionID: string, task: HumanTask, prompt: string) => {
      if (task.text && prompt.includes(task.text)) return prompt
      log(`task injected session=${sessionID} chars=${task.text.length}`)
      return `Human task (verbatim):\n\n${task.text}\n\n---\nOrchestrator DIR:\n${prompt}\n\n${YIELD_RULE}\n\n${REPORT_RULE}`
    }

    // ds-sync2: blocking delegate under the built-in name. Child session = real child of the caller (parentID), so
    // metrics + recursive delete see it; model selection/failover = the child's own `prompt` / `retry` hooks.
    const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
    type RunMessage = { type?: string; finish?: string; error?: { message?: string }; content?: { type?: string; text?: string }[] }
    type SubagentInput = { prompt?: unknown; agent?: unknown; description?: unknown; sessionID?: unknown }
    // Deny rules + target. Pure: called from `execute.before` and from the executor.
    //   continue   sessionID = child of the caller
    //   orchestrator → builder only, including continuation of existing children
    const planSubagent = async (parent: SessionID, caller: string | undefined, input: SubagentInput) => {
      const orchestrator = isOrchestratorAgent(caller)
      if (typeof input.sessionID === "string" && input.sessionID) {
        const child = await ctx.session.get({ sessionID: input.sessionID as SessionID }).catch(() => undefined)
        if (child?.parentID !== parent) throw new Error(`subagent: ${input.sessionID} is not a child session of this one`)
        const builder = isBuilderAgent(child.agent)
        if (orchestrator && !builder) throw new Error("subagent: orchestrator delegates only to builder")
        return { orchestrator, builder, continued: input.sessionID as SessionID }
      }
      const explicit = typeof input.agent === "string" && input.agent ? input.agent : undefined
      if (explicit && HOLDER_AGENTS.has(explicit)) throw new Error(DENY_HOLDER(explicit))
      if (!explicit && !orchestrator) return { orchestrator, builder: false }
      const agent = explicit && LEGACY_BUILDER.test(explicit) ? BUILDER_AGENT : explicit ?? BUILDER_AGENT
      if (orchestrator && agent !== BUILDER_AGENT) throw new Error("subagent: orchestrator delegates only to builder")
      return { orchestrator, builder: isBuilderAgent(agent), agent }
    }
    type SubagentPlan = Awaited<ReturnType<typeof planSubagent>>
    // ds-sync3: card / child title made by code, so the orchestrator sends `prompt` alone (output ×5).
    const filled = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined
    const subagentTitle = (parent: SessionID, plan: SubagentPlan, input: SubagentInput, agent?: string) =>
      filled(input.description) ?? (!plan.orchestrator ? agent ?? "subagent"
        : plan.continued ? "Round 2" : taskTitle(activeTask.get(parent)?.text))
    const subagentLog = async (raw: unknown, context: { sessionID: string; agent?: string }) => {
      const input = (raw ?? {}) as { sessionID?: unknown; last?: unknown }
      await currentAgent(context.sessionID as SessionID, context.agent)
      if (typeof input.sessionID !== "string" || !input.sessionID) throw new Error("subagent_log: sessionID required")
      const child = await ctx.session.get({ sessionID: input.sessionID as SessionID }).catch(() => undefined)
      if (child?.parentID !== context.sessionID) throw new Error(`subagent_log: ${input.sessionID} is not a child session`)
      const messages = (await ctx.session.context({ sessionID: input.sessionID as SessionID }).catch(() => [])) as Array<{
        type?: string; finish?: string; error?: { message?: string }; content?: Array<Record<string, unknown>>;
        time?: { created?: number | string }; createdAt?: number | string;
      }>
      const serialize = (value: unknown, limit: number) => {
        let text: string
        try { text = typeof value === "string" ? value : JSON.stringify(value) } catch { text = String(value) }
        return (text ?? "").replace(/\s+/g, " ").slice(0, limit)
      }
      const steps = messages.flatMap(message => (message.content ?? []).flatMap(part => {
        if (part.type !== "tool") return []
        const state = (part.state ?? {}) as Record<string, unknown>
        return [{
          tool: String(part.tool ?? part.name ?? "tool"),
          args: serialize(state.input ?? part.input ?? {}, 200),
          result: state.error ? "" : serialize(state.output ?? state.metadata ?? "", 300),
          error: state.error ? serialize(state.error, 300) : "",
        }]
      })).slice(-Math.max(1, Math.min(100, Number.isFinite(Number(input.last)) ? Math.trunc(Number(input.last)) : 10)))
      const lastPrompt = messages.findLastIndex(message => message.type === "user")
      const completed = messages.slice(lastPrompt + 1).findLast(message =>
        message.type === "assistant" && !!message.finish && message.finish !== "tool-calls")
      const finalText = (completed?.content ?? []).flatMap(part =>
        part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n")
      const last = messages.at(-1)
      const stamps = messages.map(message => message.time?.created ?? message.createdAt).filter(stamp => stamp !== undefined)
      const stamp = stamps.at(-1)
      const timestamp = typeof stamp === "string" ? Date.parse(stamp) : typeof stamp === "number" ? stamp : NaN
      const toolRunning = messages.some(message => (message.content ?? []).some(part => {
        if (part.type !== "tool") return false
        const status = (part.state as Record<string, unknown> | undefined)?.status
        return status === "running" || status === "pending"
      }))
      const activity = sessionActivity.get(input.sessionID)
      const state = last?.error || activity === "error" ? "failed"
        : activity === "busy" || activity === "retry" || toolRunning || last?.type !== "assistant" ||
          !last.finish || last.finish === "tool-calls" ? "running"
        : "idle"
      return { content: [{ type: "text" as const, text: JSON.stringify({
        state, secondsSinceLastStep: Number.isFinite(timestamp) ? Math.max(0, Math.floor((Date.now() - timestamp) / 1000)) : null,
        steps, finalText,
      }) }] }
    }
    // n-open: a human message that arrives while the call blocks releases the turn. The child keeps working; its
    // report then reaches the parent as a message (host `<background-result>` for child sessions, see `settle`).
    const detached = new Map<string, { live: boolean }>() // child → the detached wait that owns its report
    const humanWrote = (parent: SessionID, signal: AbortSignal) => new Promise<void>(resolve => {
      void (async () => {
        for await (const event of ctx.event.subscribe({ signal })) {
          if (event.type !== "session.inbox.enqueued") continue
          const data = event.data as { sessionID?: string; item?: { type?: string } }
          if (data.sessionID === parent && data.item?.type === "user") return resolve()
        }
      })().catch(() => {})
    })
    const progressLine = async (childID: SessionID, seen: number, started: number) => {
      const fresh = ((await ctx.session.context({ sessionID: childID }).catch(() => [])) as readonly RunMessage[]).slice(seen)
      const said = fresh.flatMap(message => message.type === "assistant"
        ? (message.content ?? []).flatMap(part => part.type === "text" && part.text ? [part.text.trim()] : []) : []).filter(Boolean)
      const tail = said.at(-1)?.replace(/\s+/g, " ").slice(-240)
      return `${Math.round((Date.now() - started) / 1000)} s, ${fresh.length} msgs${tail ? `; last: ${tail}` : ""}`
    }
    // Replay seam helpers (measurement only). Task key = hash of the human task text, so every arm of an exam window
    // maps the same routing message to the same recorded builder reports.
    const taskKey = (text: string) => createHash("sha256").update(String(text ?? "").trim()).digest("hex").slice(0, 16)
    const replayStub = (): string[] | { reports?: Record<string, string[]>; fallback?: string[] } | undefined => {
      const path = process.env.OPENCODE_ROLES_STUB_REPORT
        || (process.env.OPENCODE_CONFIG_DIR && existsSync(join(process.env.OPENCODE_CONFIG_DIR, "replay-stub.json"))
          ? join(process.env.OPENCODE_CONFIG_DIR, "replay-stub.json") : "")
      if (!path) return undefined
      try { return JSON.parse(readFileSync(path, "utf8")) } catch { return undefined }
    }
    // Record mode: the arm config dir holds `replay-record.on` → each builder final report is appended to the turn's
    // gate journal (GATE_DIR/decisions.jsonl, which the exam driver already saves) as an `at: "replay-record"` row.
    const recordReplay = (task: string, report: string) => {
      const dir = process.env.OPENCODE_CONFIG_DIR, gate = process.env.GATE_DIR
      if (!dir || !gate || !report || !existsSync(join(dir, "replay-record.on"))) return
      try {
        mkdirSync(gate, { recursive: true })
        appendFileSync(join(gate, "decisions.jsonl"), JSON.stringify({ at: "replay-record", key: taskKey(task), report }) + "\n")
      } catch {}
    }
    const runSubagent = async (raw: unknown, context: {
      sessionID: string; agent?: string; signal?: AbortSignal; progress?: (update: Record<string, unknown>) => Promise<void>
    }) => {
      const input = (raw ?? {}) as SubagentInput
      if (typeof input.prompt !== "string" || !input.prompt.trim()) throw new Error("subagent: prompt required")
      const parent = context.sessionID as SessionID
      const caller = await currentAgent(parent, context.agent)
      if (isBuilderAgent(caller)) throw new Error(DENY_SUBAGENT_ROLE)
      // replay-stub:begin — measurement seam: canned worker reports, no child session. Off unless the env var is set
      // (runner/replay.py: array of reports) or the arm config dir holds `replay-stub.json` (runner/exam_window.py:
      // { reports: { <task key>: [report…] }, fallback: [report…] } keyed by the human task). Live ~/.config has neither.
      const replay = replayStub()
      if (replay) {
        const key = taskKey(activeTask.get(parent)?.text ?? input.prompt)
        const counters = ((globalThis as Record<string, unknown>).__replayStubByKey ??= new Map<string, number>()) as Map<string, number>
        const used = counters.get(key) ?? 0
        counters.set(key, used + 1)
        const list = Array.isArray(replay) ? replay : (replay.reports?.[key] ?? replay.fallback ?? [])
        const report = list[Math.min(used, list.length - 1)] ?? "ST=done; RESULT=done (replay: no recorded report for this task)"
        return { content: [{ type: "text" as const, text: `sessionID: ses_replaystub${used}\n${slimReport(report)}` }],
          metadata: { status: "completed", replay: true } }
      }
      // replay-stub:end
      const plan = await planSubagent(parent, caller, input)
      let childID: SessionID
      let text = input.prompt
      let files: FileInput[] = []
      if (plan.continued) {
        // Next round: same child, its context already holds task + rules; prompt goes as is.
        childID = plan.continued
      } else {
        const agent = plan.agent
        // Task statement + human attachments for the builder are added here: orchestrator doesn't rewrite them.
        const task = plan.orchestrator && plan.builder ? activeTask.get(parent) : undefined
        if (task) {
          text = injectTask(parent, task, text)
          files = task.files
        }
        const location = (await ctx.session.get({ sessionID: parent }).catch(() => undefined) as { location?: { directory?: string } } | undefined)?.location
        const title = subagentTitle(parent, plan, input, agent) // hook skipped / fill not persisted → same title here
        const child = await ctx.session.create({
          parentID: parent, ...(agent ? { agent } : {}), title,
          location: { directory: location?.directory ?? ctx.location.directory },
        } as Parameters<typeof ctx.session.create>[0])
        childID = child.id as SessionID
        log(`subagent create session=${childID} parent=${parent} agent=${agent ?? "default"}`)
      }
      const stop = () => { void ctx.session.interrupt({ sessionID: childID, resume: false }).catch(() => {}) }
      context.signal?.addEventListener("abort", stop, { once: true })
      const previous = detached.get(childID) // a new call on the same child takes its report over
      if (previous) previous.live = false
      const watch = new AbortController()
      const started = Date.now()
      let releaseTimer: ReturnType<typeof setTimeout> | undefined
      try {
        // Live card: `session.tool.progress` replaces the running call's metadata → link to the child right away.
        try {
          await context.progress?.({ sessionID: childID, status: "running" })
        } catch {}
        if (context.signal?.aborted) throw new Error("subagent: interrupted")
        let seen = 0
        const notes: string[] = []
        // wait = until idle; guard against returning before the run started or between steps.
        let released = false
        const once = async () => {
          let found: RunMessage | undefined
          for (let idle = 0; idle < 120; idle++) {
            if (!released && context.signal?.aborted) throw new Error("subagent: interrupted")
            await ctx.session.wait({ sessionID: childID })
            const fresh = ((await ctx.session.context({ sessionID: childID })) as readonly RunMessage[]).slice(seen)
            found = fresh.findLast(message => message.type === "assistant")
            if (found && (found.error || (found.finish && found.finish !== "tool-calls"))) break
            // The run died before any reply (e.g. expired sign-in): the host leaves an error-bearing idle message.
            found = fresh.at(-1)?.error ? fresh.at(-1) : undefined
            if (found) break
            await sleep(500)
          }
          return found
        }
        // The host never offers a sign-in error to the retry hook (nothing to retry on the same account), so it is
        // handled here like a limit: pause the provider group, send the same prompt again (the prompt hook re-picks
        // the next usable model, or throws the explicit "No free model" error when none is left).
        const settle = (async () => {
          for (let attempt = 0; ; attempt++) {
            seen = ((await ctx.session.context({ sessionID: childID }).catch(() => [])) as readonly unknown[]).length
            try {
              await ctx.session.prompt({ sessionID: childID, text, ...(files.length ? { files } : {}) } as Parameters<typeof ctx.session.prompt>[0])
            } catch (error) {
              if (!notes.length) throw error
              throw new Error(`sessionID: ${childID}\nsubagent: ${notes.join("; ")}. ${error instanceof Error ? error.message : String(error)}`)
            }
            const found = await once()
            const used = state?.last(childID)
            const failure = found?.error as Failure | undefined
            if (!failure || !authFailure(failure) || !used || !isBuilderAgent(used.agent) || attempt >= builderRoutes.length) return found
            const cause = pauseCause(failure, used.model)!
            state!.cool(used.quota ?? quotaKey(used.model), untilNextProbe(), cause)
            active.delete(childID)
            notes.push(`${cause} → paused until next probe`)
            log(`model auth-pause session=${childID} agent=${used.agent} from=${used.model} cause="${cause}" error="${rawErrorText(failure)}"`, true)
          }
        })()
        settle.catch(() => {})
        const first = process.env.OPENCODE_ROLES_DETACH === "0" ? "done" as const
          : await Promise.race([
            settle.then(() => "done" as const, () => "done" as const),
            humanWrote(parent, watch.signal).then(() => "human" as const),
            ...(plan.builder ? [new Promise<"timer">(resolve => {
              releaseTimer = setTimeout(() => resolve("timer"), 20_000)
            })] : []),
          ])
        if (first !== "done" && !context.signal?.aborted) {
          released = true
          const mark = { live: true }
          detached.set(childID, mark)
          context.signal?.removeEventListener("abort", stop)
          const recordKey = activeTask.get(parent)?.text ?? input.prompt
          void settle.then(final => {
            recordReplay(recordKey, (final?.content ?? []).flatMap(part => part.type === "text" && part.text ? [part.text] : []).join("\n").trim())
            if (detached.get(childID) === mark) detached.delete(childID)
            log(`subagent detached-done session=${childID} parent=${parent} live=${mark.live}`)
          }, () => { if (detached.get(childID) === mark) detached.delete(childID) })
          log(`subagent detach session=${childID} parent=${parent}`)
          return {
            content: [{ type: "text" as const, text: `sessionID: ${childID}\nSTILL RUNNING (${await progressLine(childID, seen, started)}). ` +
              (first === "timer"
                ? `Released after 20 s. End this turn now; do not wait, poll, or call subagent again for the running task. `
                : `Released because the human wrote. Answer them now from what you know; no new subagent call for the running task. `) +
              `Its report arrives by itself as a message. Human changes the task → subagent with this sessionID + the change.` }],
            metadata: { sessionID: childID, status: "completed" },
          }
        }
        const last = await settle
        if (context.signal?.aborted) throw new Error("subagent: interrupted")
        // n-slim: no model line in the head (sessionID stays — re-DIR needs it; the model
        // is in childModel/trace, details in the child session and the builder DOC file).
        await childModel(childID, parent).catch(() => undefined)
        const head = `sessionID: ${childID}${notes.length ? `\nnote: ${notes.join("; ")}` : ""}`
        if (!last) throw new Error(`${head}\nsubagent: child went idle without a final message`)
        const report = (last.content ?? []).flatMap(part => part.type === "text" && part.text ? [part.text] : []).join("\n").trim()
        log(`subagent done session=${childID} finish=${last.finish ?? "error"} chars=${report.length}`)
        recordReplay(activeTask.get(parent)?.text ?? input.prompt, report)
        if (last.error) throw new Error(`${head}\nsubagent: child failed: ${last.error.message ?? "error"}${report ? `\n${report}` : ""}`)
        return {
          content: [{ type: "text" as const, text: `${head}\n${slimReport(report) || `(empty final message, finish=${last.finish})`}` }],
          metadata: { sessionID: childID, status: "completed" },
        }
      } finally {
        clearTimeout(releaseTimer)
        watch.abort()
        context.signal?.removeEventListener("abort", stop)
      }
    }

    // permissions by agent
    if (ctx.tool.transform) await ctx.tool.transform(editor => {
      // Same effective name as the built-in → later registration wins; its options (namespace, permission) are kept
      // so the client renders the same card. Description + schema = paid constant prefix: keep short.
      const builtin = (editor as { get?: (id: string) => { options?: Record<string, unknown> } | undefined }).get?.("subagent")
      editor.add({
        name: "subagent",
        description: "Run agent, wait for its report.",
        input: {
          type: "object",
          properties: {
            prompt: { type: "string" }, agent: { type: "string" },
            description: { type: "string" }, sessionID: { type: "string" },
          },
          required: ["prompt"], additionalProperties: false,
        },
        options: { ...builtin?.options, codemode: false },
        execute: (input, context) => runSubagent(input, context),
      })
      editor.add({
        name: "subagent_log",
        description: "Inspect a child session's recent steps without a model call.",
        input: {
          type: "object",
          properties: { sessionID: { type: "string" }, last: { type: "number", default: 10 } },
          required: ["sessionID"], additionalProperties: false,
        },
        options: { codemode: false },
        execute: (input, context) => subagentLog(input, context),
      })
      editor.add({
        name: "loop",
        description: "Improvement loop of this project: brief = state + how to direct it; rules = full method.",
        input: {
          type: "object",
          properties: { cmd: { type: "string", enum: ["brief", "rules", "status", "init", "setup", "new", "stop", "go", "note", "health", "lock"] }, text: { type: "string" } },
          required: ["cmd"], additionalProperties: false,
        },
        options: { codemode: false },
        execute: (input, context) => runLoop(input, context),
      })
    })
    await ctx.permission.hook("evaluate", async (event) => {
      const { action, resources, sessionID } = event
      const agent = await currentAgent(sessionID, event.agent)
      const responseTools = agent === AUTO_AGENT && gateResponseTurn(sessionID) ? gateResponseTools() ?? NO_RESPONSE_TOOLS : undefined
      if (responseTools) {
        // c25 gatekeeper weak turn, ALWAYS (with file reading or without): only the actions the turn keeps, and those on
        // anything but secret files (the same test as for builders, plus search patterns that name a secret file);
        // every other action is refused. Without GATE_WEAK_READ the turn keeps nothing → every action is refused.
        // ctx_execute (web lookup) also asks the shell sub-action for its shell code; roles execute.before validates
        // the code against the TinyFish allowlist before it runs.
        const webSandbox = responseTools.has("ctx_execute") && action === "shell"
        const allowed = responseTools.has(action) || webSandbox
        const loop = allowed && resources.some((r) => typeof r === "string" && (loopTarget(ctx.location.directory, r) || (action !== "read" && LOOP_PATTERN.test(r))))
        if (loop) gateResponseLoopDenied(sessionID, action)
        const message = !allowed ? (responseTools.size ? DENY_RESPONSE_ACTION : DENY_RESPONSE_ALL)
          : loop ? DENY_RESPONSE_LOOP
          : (action === "read" && !resources.length) || resources.some((r) => typeof r !== "string" || envTarget(ctx.location.directory, r)) ? DENY_ENV : undefined
        if (!message) return
        event.effect = "deny"
        event.message = message
        log(`deny weak session=${sessionID} action=${action} resources=${resources.join(",")}`)
        return
      }
      if (isOrchestratorAgent(agent)) {
        let message: string | undefined
        // Orchestrator writes only to scratch: edit modifies, write/patch create.
        // Tightening (loosening forbidden): outside scratch — deny for all writers.
        if (["edit", "write", "patch", "apply_patch", "multiedit"].includes(action) &&
          !resources.every((r) => SCRATCH.test(normalize(r)))) message = DENY_EDIT
        else if (action === "read" && (!resources.length ||
          !resources.every((r) => INSTRUCTION_FILE.test(r) || inScratch(ctx.location.directory, r) || inProjectLoop(ctx.location.directory, r) ||
            (stateReadTarget(ctx.location.directory, r) && !envTarget(ctx.location.directory, r))))) message = DENY_READ
        else if (action === "webfetch") message = DENY_WEBFETCH
        else if (action === "shell") message = DENY_SHELL

        if (!message) return
        event.effect = "deny"
        event.message = message
        log(`deny session=${sessionID} action=${action} resources=${resources.join(",")}`)
        return
      }

      const member = memberPermission(agent, action, resources, ctx.location.directory)
      if (!member) return
      event.effect = member.effect
      if (member.message) event.message = member.message
      if (member.effect === "deny") {
        logMemberDenial(action, agent, sessionID, undefined)
        log(`deny session=${sessionID} agent=${agent} action=${action} resources=${resources.join(",")}`)
      }
    })

    await ctx.tool.hook("execute.before", async (event) => {
      const agent = await currentAgent(event.sessionID, event.agent)
      // weak turn: a search rooted in `loop/` (the `path` argument is not a permission resource) is refused here
      if ((event.tool === "grep" || event.tool === "glob") && agent === AUTO_AGENT && gateResponseTurn(event.sessionID)) {
        const path = (event.input as { path?: unknown } | undefined)?.path
        if (typeof path === "string" && loopTarget(ctx.location.directory, path)) {
          gateResponseLoopDenied(event.sessionID, event.tool)
          log(`deny weak session=${event.sessionID} action=${event.tool} resources=${path} (loop)`)
          throw new Error(DENY_RESPONSE_LOOP)
        }
      }
      // Gate-response (quick-answer) turn: read only project files, bounded parts (offset+limit → limit ≤200),
      // at most 4 reads per turn. Secrets / loop/** are refused by the permission hook above; repeated here.
      if (event.tool === "read" && agent === AUTO_AGENT && gateResponseTurn(event.sessionID) && gateResponseTools()) {
        const input = (event.input ?? {}) as { path?: unknown; filePath?: unknown; file_path?: unknown; offset?: unknown; limit?: unknown }
        const rawPath = typeof input.path === "string" ? input.path
          : typeof input.filePath === "string" ? input.filePath
          : typeof input.file_path === "string" ? input.file_path : undefined
        const deny = (message: string): never => {
          log(`deny response-read session=${event.sessionID} action=read reason=${message.slice(0, 40)}`)
          throw new Error(message)
        }
        if (rawPath === undefined || !inProjectPath(ctx.location.directory, rawPath)) deny(DENY_RESPONSE_READ_PATH)
        if (envTarget(ctx.location.directory, rawPath)) deny(DENY_ENV)
        if (loopTarget(ctx.location.directory, rawPath)) { gateResponseLoopDenied(event.sessionID, "read"); deny(DENY_RESPONSE_LOOP) }
        const turn = responseTurnID(event.sessionID)
        const previous = responseReads.get(event.sessionID)
        const entry = previous && previous.turn === turn ? previous : { turn, count: 0 }
        if (entry.count >= RESPONSE_MAX_READS) deny(DENY_RESPONSE_READ_COUNT)
        entry.count++
        if (responseReads.size > 256 && !responseReads.has(event.sessionID)) responseReads.delete(responseReads.keys().next().value as string)
        responseReads.set(event.sessionID, entry)
        if (typeof input.limit !== "number" || !Number.isFinite(input.limit) || input.limit < 1 || input.limit > RESPONSE_MAX_LINES)
          input.limit = RESPONSE_MAX_LINES
        log(`response-read session=${event.sessionID} turn=${turn ?? "-"} n=${entry.count} lines=${input.limit}`)
        return
      }
      // Gate-response (quick-answer) web lookup: TinyFish search/fetch ONLY through ctx_execute shell sandbox,
      // ≤3 searches + ≤3 fetches per turn, read-only, no secrets/loop/project data, report only to scratchpad/reports/web-*.md.
      if ((event.tool === "ctx_execute" || event.tool === "context-mode_ctx_execute") && agent === AUTO_AGENT && gateResponseTurn(event.sessionID)) {
        const deny = (message: string): never => {
          log(`deny response-web session=${event.sessionID} tool=${event.tool} reason=${message.slice(0, 48)}`)
          throw new Error(message)
        }
        if (!gateResponseTools()?.has("ctx_execute")) deny(DENY_RESPONSE_ACTION)
        const input = event.input as { language?: unknown; code?: unknown } & Record<string, unknown> | undefined
        if (!input || typeof input !== "object" || Object.keys(input).some((key) => key !== "language" && key !== "code")) deny(DENY_RESPONSE_WEB)
        if (input.language !== "shell") deny(DENY_RESPONSE_WEB)
        const check = validateResponseWebCode(String(input.code ?? ""), ctx.location.directory)
        if (!check.ok) deny(check.error)
        const turn = responseTurnID(event.sessionID)
        const previous = responseWeb.get(event.sessionID)
        const entry = previous && previous.turn === turn ? previous : { turn, searches: 0, fetches: 0 }
        if (entry.searches + check.searches > RESPONSE_MAX_SEARCHES || entry.fetches + check.fetches > RESPONSE_MAX_FETCHES) deny(DENY_RESPONSE_WEB_COUNT)
        entry.searches += check.searches
        entry.fetches += check.fetches
        if (responseWeb.size > 256 && !responseWeb.has(event.sessionID)) responseWeb.delete(responseWeb.keys().next().value as string)
        responseWeb.set(event.sessionID, entry)
        gateResponseWeb(event.sessionID, { searches: entry.searches, fetches: entry.fetches })
        log(`response-web session=${event.sessionID} turn=${turn ?? "-"} searches=${entry.searches} fetches=${entry.fetches}`)
        return
      }
      if (event.tool === "subagent") {
        // Deny rules only (pure, repeated by the executor): they hold even if the host skips hooks for
        // plugin tools or the override is inactive. Injection / redirect / attachments = executor, once.
        const input = (event.input ?? {}) as SubagentInput
        const plan = await planSubagent(event.sessionID, agent, input)
        // ds-sync3: orchestrator sends `prompt` alone; `agent` + `description` are written into the stored input
        // (UI card) here. Replacement = assignment: the host copies `event.input` back after the hook.
        if (!plan.orchestrator || typeof input !== "object") return
        const fill: { agent?: string; description?: string } = {}
        if (!plan.continued && plan.agent && input.agent !== plan.agent) fill.agent = plan.agent
        if (!filled(input.description)) fill.description = subagentTitle(event.sessionID, plan, input)
        if (fill.agent || fill.description) event.input = { ...input, ...fill }
        return
      }
      const shell = event.tool === "bash" || event.tool === "shell"
      const outer = event.tool === "execute"
      if (isBuilderAgent(agent)) {
        const deny = (message: string): never => {
          logMemberDenial(event.tool, agent, event.sessionID, event.input)
          throw new Error(message)
        }
        if (outer && isShowReport((event.input as { code?: unknown } | undefined)?.code)) return
        if (outer) deny(DENY_EXECUTE)
        if (CONTEXT_TOOL.test(event.tool)) deny(DENY_MEMBER_TOOL)
        if (shell) {
          const input = event.input as { command?: unknown } | undefined
          if (typeof input?.command !== "string") {
            deny(DENY_SHELL_INPUT)
          }
          // Text .env screen before launch: builder has no sandbox.
          if (shellReadsEnv(ctx.location.directory, input.command)) deny(DENY_ENV)
          if (loopDriverCommand(input.command)) deny(DENY_WORKER_LOOP)
          // Builder runs w/o sandbox-exec: macOS forbids nested profiles,
          // else runner/run.py --sandbox auto won't start from builder shell.
          // No secrets in its env (scrubbed at launch); direct file reads held by
          // the text screen above; the rest is listed in the cleanEnvShell comment.
          input.command = cleanEnvShell(input.command)
          return
        }
      }
      // Orchestrator state read: allowlist only, one per turn, ≤50 lines (clamped here).
      // Gate response turns keep their own rights (permission hook above) — not counted here.
      if (event.tool === "read" && isOrchestratorAgent(agent) && !(agent === AUTO_AGENT && gateResponseTurn(event.sessionID))) {
        const input = (event.input ?? {}) as { path?: unknown; filePath?: unknown; file_path?: unknown; limit?: unknown }
        const rawPath = typeof input.path === "string" ? input.path
          : typeof input.filePath === "string" ? input.filePath
          : typeof input.file_path === "string" ? input.file_path : undefined
        if (rawPath !== undefined && stateReadTarget(ctx.location.directory, rawPath) && !envTarget(ctx.location.directory, rawPath)) {
          const used = stateReadsThisTurn.get(event.sessionID) ?? 0
          if (used >= STATE_READS_PER_TURN) {
            log(`deny state-read session=${event.sessionID} tool=read (one per turn)`)
            throw new Error(DENY_STATE_READ)
          }
          stateReadsThisTurn.set(event.sessionID, used + 1)
          if (typeof input.limit !== "number" || !Number.isFinite(input.limit) || input.limit < 1 || input.limit > STATE_MAX_LINES)
            input.limit = STATE_MAX_LINES
          log(`state-read session=${event.sessionID} lines=${input.limit}`)
        }
        return
      }
      if (!outer && !shell && !CONTEXT_TOOL.test(event.tool)) return
      if (!isOrchestratorAgent(agent)) return
      // Combo orchestrator runs neither shell nor Code Mode: builder does the verification.
      if (shell || outer) {
        log(`deny shell session=${event.sessionID} tool=${event.tool}`)
        throw new Error(`${DENY_SHELL}`)
      }
      log(`deny session=${event.sessionID} action=context-mode`)
      throw new Error(`${DENY_CONTEXT}`)
    })

    await ctx.tool.hook("execute.after", async (event) => {
      try {
        const agent = await currentAgent(event.sessionID, event.agent)
        if (!isOrchestratorAgent(agent)) return
        if (event.status !== "completed" || event.tool === "skill" || event.tool === "question") return
        // c25 gatekeeper weak turn with file reading: a search over the tree must not hand out lines of secret files
        // (the read of such a file is refused by the permission hook; grep walks into them on its own).
        if (event.tool === "grep" && agent === AUTO_AGENT && gateResponseTurn(event.sessionID) && gateResponseTools()) {
          // grep result paths are relative to the session directory (or absolute); the searched path may be a file,
          // so resolving rows against it produced ENOTDIR -> envTarget fail-closed -> every match looked secret.
          const base = ctx.location.directory
          // lines of `loop/**` are not handed out either (a search from the project root walks into it): hidden + hand-over
          const inLoop = (path: unknown) => typeof path === "string" && (loopTarget(base, path) || loopTarget(base, resolve(base, path)))
          const secret = (path: unknown) => typeof path !== "string" || envTarget(base, path) || envTarget(ctx.location.directory, path) || inLoop(path)
          const rows = (event.result as { output?: unknown })?.output
          if (Array.isArray(rows)) {
            const kept = rows.filter((row) => !secret(row?.entry?.path)), hidden = rows.length - kept.length
            if (rows.some((row) => inLoop(row?.entry?.path))) gateResponseLoopDenied(event.sessionID, "grep")
            if (hidden || secret(base)) {
              const files = new Map<string, string[]>()
              for (const row of secret(base) ? [] : kept) {
                const file = resolve(base, row.entry.path)
                files.set(file, [...(files.get(file) ?? []), `  Line ${row.line}: ${String(row.text ?? "").replace(/\n$/, "")}\n`])
              }
              const shown = secret(base) ? [] : kept
              const text = `Found ${shown.length} matches\n${[...files].map(([file, lines]) => `${file}:\n${lines.join("\n")}`).join("")}(matches in protected secret files are not shown: ${DENY_ENV})\n`
              event.result = { ...event.result, output: shown, content: [{ type: "text", text }], metadata: { ...((event.result as { metadata?: object }).metadata ?? {}), matches: shown.length } }
              log(`weak grep: ${rows.length - shown.length} secret match(es) hidden session=${event.sessionID}`)
            }
          } else if (event.result) {
            // unknown result shape: nothing can be filtered safely → nothing is handed out
            event.result = { ...event.result, output: [], content: [{ type: "text", text: DENY_ENV }] }
          }
        }
        // `subagent`: the executor already put `sessionID` + `model` lines into the text.
        // n-slim: the subagent executor already slimmed its report (slimReport);
        // the generic clip below must not re-cut or pad it.
        if (event.tool === "subagent") return
        // context-mode keeps full output in index for ctx_search; raised limits leave more room for search results.
        const [maxLines, maxChars] = [200, 20000]
        const { result } = event
        let { content, output } = result
        if (typeof content === "string") {
          const cut = clip(content, maxLines, maxChars)
          if (cut) content = clippedText(cut)
        } else if (content !== undefined) {
          if (!Array.isArray(content) || !content.every((part) =>
            part?.type === "text" ? typeof part.text === "string" : part?.type === "file" && typeof part.uri === "string"
          )) return
          const text = content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")
          const cut = clip(text, maxLines, maxChars)
          if (cut) {
            let remaining = cut.prefix.length
            const parts: typeof content[number][] = []
            for (const part of content) {
              if (part.type === "file") parts.push(part)
              else if (remaining > 0) {
                parts.push({ ...part, text: part.text.slice(0, remaining) })
                remaining -= part.text.length + 1
              }
            }
            content = [...parts, { type: "text", text: cut.notice }]
          }
        }
        if (typeof output === "string") {
          const cut = clip(output, maxLines, maxChars)
          if (cut) output = clippedText(cut)
        }
        if (content !== result.content || output !== result.output) event.result = { ...result, content, output }
      } catch {}
    })
    return () => {
      controller.abort()
    }
  },
})
