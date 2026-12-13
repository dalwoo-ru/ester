#!/usr/bin/env node
// Ester procedure: the only writer of ledger.jsonl, charter.md, blank.md and biography.md.
//   node ester.mjs verify                      chain + files; exit 1 on any mismatch
//   node ester.mjs state                       what is adopted, who signed
//   node ester.mjs status                      every proposal and where it stands
//   node ester.mjs propose <file.md> | --all   register a file of proposals/ (scope check first)
//   node ester.mjs round <id> --models <file.json> [--commit] [--deploy-live] [--publish] [--until <ISO>] [--caller-dir <dir>]
//     one command for a whole item: probe the 3 rows (wait-loop w/ backoff on pause/limit, never substitute),
//     ballots parallel (3 models × 3, re-ask only unstable), amend auto-revised in-run up to 3 rounds,
//     ledger rows flushed in one write; --deploy-live/--publish only act when adopted
//   node ester.mjs revise <id> <file.md> --by <author>     the changed text after an `amend` round
//   node ester.mjs confirm|withhold <id> --by <person> --text "…"   the person's word on a mechanics ballot that passed
//   node ester.mjs invite <route id>           the whole charter to a model that has not signed it
//   node ester.mjs reflect <route id>          after a decline: ask the signed parts, file what they propose
//   node ester.mjs first-question              once after Genesis: one question to each signed part
// Models: --models <file.json> = [{ key, name, part: attention|response|deep, work }] — the three Roles rows as they are now.
// Transport: ESTER_BALLOT_JOBS = the folder the ballot plugin of a running OpenCode server watches (`ballot-rig.ts`).
import { execFileSync, execFile } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync, cpSync, appendFileSync, unlinkSync } from "node:fs"
import { promisify } from "node:util"
import { homedir } from "node:os"
const runApi = promisify(execFile)
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as core from "../plugins/ester-core.mjs"

const DIR = process.env.ESTER_DIR ?? dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const flag = (name) => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1] ?? true }
const has = (name) => args.includes(name)
const out = (value) => console.log(typeof value === "string" ? value : JSON.stringify(value, null, 1))

const models = () => {
  const file = flag("--models") ?? process.env.ESTER_MODELS
  if (!file) throw new Error("--models <file.json> is required")
  const list = JSON.parse(readFileSync(file, "utf8"))
  for (const part of ["attention", "response", "deep"]) if (list.filter(model => model.part === part).length !== 1) throw new Error(`--models: exactly one model for the part ${part}`)
  return list
}
let seq = 0
const ask = async (model, prompt) => {
  const jobs = process.env.ESTER_BALLOT_JOBS
  if (!jobs) throw new Error("ESTER_BALLOT_JOBS is not set: no way to reach a model")
  mkdirSync(jobs, { recursive: true })
  const id = `b${Date.now()}-${process.pid}-${++seq}`
  writeFileSync(join(jobs, `${id}.job.json`), JSON.stringify({ id, model: core.ballotKey(model), prompt, abortMs: 240000 }))
  const answer = join(jobs, `${id}.resp.json`)
  const started = Date.now()
  while (!existsSync(answer)) { if (Date.now() - started > 300000) throw new Error("no reply in 300 s"); await new Promise(done => setTimeout(done, 400)) }
  const reply = JSON.parse(readFileSync(answer, "utf8"))
  if (reply.error) throw new Error(reply.error)
  return reply
}
const git = (...argv) => execFileSync("git", ["-C", DIR, ...argv], { encoding: "utf8" }).trim()
const head = () => { try { return git("rev-parse", "HEAD") } catch { return null } }
const commit = (message) => { git("add", "--", "."); try { git("commit", "-q", "-m", message, "--", ".") } catch { return null } return head() }
const guard = () => { const checked = core.verify(DIR); if (!checked.ok) { out({ verify: "FAILED", errors: checked.errors }); process.exit(1) } return checked.rows }

const command = args[0]
if (command === "verify") {
  const checked = core.verify(DIR)
  out(checked.ok ? `ok: ${checked.rows.length} rows, head ${checked.rows.at(-1)?.hash ?? "(empty)"}` : { verify: "FAILED", errors: checked.errors })
  process.exit(checked.ok ? 0 : 1)
} else if (command === "state") {
  const state = core.loadState(DIR)
  out({ ...state, paragraph: state.paragraph })
} else if (command === "status") {
  const rows = guard()
  const ids = [...new Set(rows.filter(row => row.type === "proposal" || row.type === "out-of-scope").map(row => row.proposal))]
  for (const id of ids) out(`${id}  ${JSON.stringify(core.status(rows, id))}  ${core.currentFile(rows, id) ?? ""}`)
} else if (command === "propose") {
  const rows = guard()
  const known = new Set(rows.filter(row => ["proposal", "revision", "out-of-scope"].includes(row.type)).map(row => row.file))
  const files = has("--all") ? core.proposalFiles(DIR).filter(file => !known.has(file)) : [args[1]]
  for (const file of files) { const row = core.register(DIR, file); out(`${row.proposal}  ${row.type}${row.hits ? "  " + JSON.stringify(row.hits) : ""}`) }
} else if (command === "revise") {
  guard()
  const row = core.revise(DIR, args[1], args[2], flag("--by"))
  out(`${row.proposal}  ${row.type}${row.hits ? "  " + JSON.stringify(row.hits) : ""}`)
} else if (command === "vote") {
  guard()
  const sha = head()
  const result = await core.runRound(DIR, args[1], models(), ask, { anchor: sha ? { git: sha, note: "commit of the repository that holds this ledger, before the round" } : undefined })
  out({ proposal: args[1], round: result.round, result: result.result, choice: result.choice, why: result.why, outcomes: result.outcomes })
  if (has("--commit")) out(`commit ${commit(`ester: proposal ${args[1]}, round ${result.round}: ${result.result}`)}`)
} else if (command === "invite") {
  guard()
  const model = models().find(item => core.modelKey(item.key) === core.modelKey(args[1]))
  if (!model) throw new Error("the model is in none of the three Roles rows")
  const row = await core.invite(DIR, model, ask)
  // a void round (a call did not come back) is no answer of the model: said so, exit 3, and it can be run again
  if (row.type === "void") { out({ model: row.model, result: "void", attempt: row.attempt, why: row.why, errors: row.errors }); process.exitCode = 3 }
  else out({ model: row.model, outcome: row.outcome, attempt: row.attempt, reasons: row.reasons })
  if (has("--commit")) out(`commit ${commit(`ester: invitation of ${row.model}: ${row.type === "void" ? "void" : row.outcome}`)}`)
} else if (command === "reflect") {
  guard()
  const state = core.loadState(DIR)
  const signers = models().filter(item => core.isSigned(state, item.key))
  out({ filed: await core.reflect(DIR, args[1], signers, ask) })
} else if (command === "first-question") {
  guard()
  const state = core.loadState(DIR)
  const rows = await core.firstQuestion(DIR, models().filter(item => core.isSigned(state, item.key)), ask)
  for (const row of rows) out({ model: row.model, part: row.part, raw: row.raw })
  if (has("--commit")) out(`commit ${commit("ester: the first question after Genesis")}`)
} else if (command === "inquire") {
  // node ester.mjs inquire <file of inquiries/> --model <route id> --part <part> [--samples 3]: a question outside any vote
  guard()
  const rows = await core.inquire(DIR, { file: args[1], model: flag("--model"), part: flag("--part"), samples: Number(flag("--samples") ?? 3) }, ask)
  for (const row of rows) out(`--- row ${row.n}, sample ${row.sample}${row.error ? ` ERROR ${row.error}` : ""}\n${row.raw}`)
} else if (command === "reword") {
  // node ester.mjs reword <id> <file of proposals/> --by <who> --why <reason>: a never-voted proposal, new wording
  guard()
  const row = core.reword(DIR, args[1], args[2], { by: flag("--by"), why: flag("--why") })
  out(`${args[1]}  ${row.type}${row.hits ? `  ${row.hits.join("; ")}` : ""}`)
} else if (command === "recheck") {
  guard()
  for (const id of args.slice(1)) { const row = core.recheck(DIR, id); out(`${id}  ${row ? `out-of-scope: ${row.hits.join("; ")}` : "in scope"}`) }
} else if (command === "void") {
  // a tally made wrong by a fault of the procedure itself, with no ballot recorded: named, explained, run again
  guard()
  const row = core.voidTally(DIR, args[1], flag("--why"))
  out(`row ${row.n} void ${row.proposal} round ${row.round}`)
} else if (command === "confirm" || command === "withhold") {
  // node ester.mjs confirm|withhold <id> --by <the person> --text "<his written words>": a mechanics ballot that passed
  guard()
  const row = core.confirm(DIR, args[1], { by: flag("--by"), text: flag("--text"), withhold: command === "withhold" })
  out(`${args[1]}  ${row.type}${row.outcome ? ` ${row.outcome}` : ""}  row ${row.n}`)
} else if (command === "round") {
  // One command for a whole item. Transport: the live server's sessionless generate/text (no agent, no session,
  // no tools, no history, no role text — the same call the ballot plugin makes), reached through the `opencode`
  // CLI from a neutral caller dir (a project checkout may disable ballot models). No second server, no file copies.
  guard()
  const id = args[1]
  if (!id) throw new Error("round <id> is required")
  const list = models()
  const callerDir = flag("--caller-dir") ?? process.env.ESTER_CALLER_DIR
  if (!callerDir) throw new Error("--caller-dir <dir> (or ESTER_CALLER_DIR) is required: the directory the opencode CLI is called from decides which models resolve")
  mkdirSync(callerDir, { recursive: true })
  const mskNow = () => Date.now() + 3 * 3600 * 1000
  const defaultUntil = () => { const w = new Date(mskNow()); let dl = Date.UTC(w.getUTCFullYear(), w.getUTCMonth(), w.getUTCDate(), 20, 40); if (dl <= Date.now()) dl += 86400000; return new Date(dl).toISOString() } // 23:40 MSK
  const until = new Date(flag("--until") ?? defaultUntil()).getTime()
  if (Number.isNaN(until)) throw new Error("--until is not a date")
  const api = async (model, prompt) => {
    const cut = String(model).indexOf("/")
    const payload = JSON.stringify({ prompt, model: { providerID: String(model).slice(0, cut), id: String(model).slice(cut + 1) } })
    const started = Date.now()
    let stdout = "", stderr = ""
    try { ({ stdout, stderr } = await runApi("opencode", ["api", "post", "/api/experimental/generate/text", "--data", payload], { cwd: callerDir, timeout: 300000, maxBuffer: 64 * 1024 * 1024 })) }
    catch (error) { stdout = String(error.stdout ?? ""); stderr = String(error.stderr ?? error.message ?? error); const e = classify(stdout, stderr); e.message = `call did not come back: ${e.message}`; throw e }
    const m = `${stdout}\n${stderr}`.match(/\{[\s\S]*\}/)
    let body = null
    try { body = JSON.parse(m ? m[0] : "") } catch { /* handled below */ }
    if (!body || typeof body?.data?.text !== "string") throw Object.assign(new Error(`unreadable generate response: ${`${stdout}\n${stderr}`.slice(0, 300)}`), { retryable: true })
    return { text: body.data.text, at: new Date(started).toISOString(), ms: Date.now() - started }
  }
  const classify = (stdout, stderr) => {
    const msg = `${stdout}\n${stderr}`.replace(/\s+/g, " ").trim().slice(0, 500)
    const tag = /"_tag":"([A-Za-z]+)"/.exec(msg)?.[1] ?? ""
    if (/ModelNotFound|Unauthorized|activate|ProviderNotFound|UnsupportedModel|"status":4/i.test(msg + tag)) return Object.assign(new Error(msg), { retryable: false, tag })
    return Object.assign(new Error(msg), { retryable: true, tag })
  }
  const ask = async (model, prompt) => api(core.ballotKey(model), prompt) // reasoning on: the row variant is dropped
  // reachability probe: one tiny call per row; pause/limit → wait with backoff (no model turns while waiting)
  const waits = [30, 60, 120, 300]
  let attempt = 0, probeCalls = 0
  for (;;) {
    const results = await Promise.all(list.map(async (model) => { probeCalls++; try { await ask(model.key, "Reply with one word: ok"); return { model, ok: true } } catch (error) { return { model, ok: false, error } } }))
    const fatal = results.filter(result => !result.ok && !result.error.retryable)
    if (fatal.length) throw new Error(`STOP, no substitute: unreachable rows: ${fatal.map(result => `${core.modelKey(result.model.key)}: ${result.error.message}`).join("; ")}`)
    const waiting = results.filter(result => !result.ok)
    if (!waiting.length) break
    const seconds = waits[Math.min(attempt++, waits.length - 1)]
    if (Date.now() + seconds * 1000 > until) throw new Error(`STOP, no substitute: rows still paused/limited past the deadline: ${waiting.map(result => core.modelKey(result.model.key)).join(", ")}`)
    console.error(`probe: ${waiting.map(result => `${core.modelKey(result.model.key)} (${result.error.message.slice(0, 120)})`).join("; ")} — waiting ${seconds}s, no model turns`)
    await new Promise(done => setTimeout(done, seconds * 1000))
  }
  const t0 = Date.now()
  let calls = 0
  const counting = async (model, prompt) => { calls++; return ask(model, prompt) }
  let voids = 0, outcome = null
  core.beginBatch(DIR)
  try {
    for (;;) {
      const state = core.status(core.readLedger(DIR), id)
      if (state.state !== "open") { outcome = state; break }
      if (state.round >= 3) throw new Error(`${id}: round limit reached without adoption`)
      const sha = head()
      const result = await core.runRound(DIR, id, list, counting, { anchor: sha ? { git: sha, note: "commit of the repository that holds this ledger, before the round" } : undefined })
      if (result.result === "void") { if (++voids > 3) throw new Error(`${id}: 3 void rounds in a row, stopping`); console.error(`round ${result.round} void (${result.why}), running it again`); continue }
      if (result.result === "amend") {
        const pick = core.pickAmendText(core.readLedger(DIR), id, result.round)
        const file = core.currentFile(core.readLedger(DIR), id)
        const source = readFileSync(join(DIR, "proposals", file), "utf8")
        const next = `${id}.auto-r${result.round + 1}.md`
        writeFileSync(join(DIR, "proposals", next), `${source.slice(0, source.indexOf("\n---\n"))}\n---\n${pick.text.trim()}\n`)
        core.revise(DIR, id, next, `procedure (auto amend of ${pick.model} sample ${pick.sample}, round ${result.round})`)
        console.error(`amend: revised from ${pick.model}, running round ${result.round + 1}`)
        continue
      }
      if (result.result === "split") throw new Error(`${id}: the models chose differently, a human breaks this tie`)
      outcome = result
      break
    }
  } finally {
    console.error(`flushed ${core.endBatch(DIR)} ledger rows`)
  }
  const wallMs = Date.now() - t0
  out({ proposal: id, result: outcome.result ?? outcome.state, round: outcome.round, outcomes: outcome.outcomes, rounds: core.status(core.readLedger(DIR), id), calls: { probe: probeCalls, ballot: calls }, wallMs })
  const adopted = outcome.result === "adopted" || outcome.state === "adopted"
  if (adopted && has("--deploy-live")) {
    const live = join(homedir(), ".config", "opencode", "ester")
    if (!existsSync(live)) throw new Error(`--deploy-live: no live dir ${live}`)
    const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "")
    const backup = join(DIR, "..", "backups", `pre-ontology-${stamp}`)
    mkdirSync(backup, { recursive: true })
    for (const name of ["ledger.jsonl", "charter.md", "blank.md", "biography.md"]) if (existsSync(join(live, name))) cpSync(join(live, name), join(backup, name))
    writeFileSync(join(backup, "rollback.sh"), `#!/bin/sh\n# rollback this deploy: restore the live ester dir\nset -eu\nfor f in ledger.jsonl charter.md blank.md biography.md; do [ -f "$PWD/$f" ] && cp "$PWD/$f" ${JSON.stringify(live)}/$f; done\necho restored\n`)
    for (const name of ["ledger.jsonl", "charter.md", "blank.md"]) { cpSync(join(DIR, name), join(live, name)); execFileSync("cmp", ["-s", join(DIR, name), join(live, name)]) }
    if (existsSync(join(DIR, "biography.md"))) { cpSync(join(DIR, "biography.md"), join(live, "biography.md")); execFileSync("cmp", ["-s", join(DIR, "biography.md"), join(live, "biography.md")]) }
    else if (existsSync(join(live, "biography.md"))) unlinkSync(join(live, "biography.md"))
    out({ deployed: live, backup })
  }
  if (adopted && has("--publish")) {
    execFileSync("git", ["-C", join(DIR, ".."), "push"], { encoding: "utf8" })
    const rows = core.readLedger(DIR)
    writeFileSync(join(DIR, "stamps", `head-${rows.length}.txt`), rows.at(-1).hash + "\n")
    try { execFileSync("ots", ["stamp", join(DIR, "stamps", `head-${rows.length}.txt`)], { encoding: "utf8", timeout: 120000 }) } catch { console.error("ots stamp unavailable, head file kept for later stamping") }
    execFileSync("sh", [join(DIR, "mirror.sh")], { encoding: "utf8", timeout: 180000 })
    core.append(DIR, { type: "publish", proposal: id, head: rows.at(-1).hash })
    out({ published: true })
  }
  if (has("--commit")) out(`commit ${commit(`ester: round ${id}: ${outcome.result ?? outcome.state}`)}`)
} else if (command === "note") {
  // a row the procedure writes about its own run (mirror, timestamp proof, push): type and a JSON object
  guard()
  const row = core.append(DIR, { type: args[1], ...JSON.parse(args[2] ?? "{}") })
  out(`row ${row.n} ${row.type} ${row.hash}`)
} else {
  out(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 14).join("\n"))
  process.exit(command ? 1 : 0)
}
