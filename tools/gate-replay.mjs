#!/usr/bin/env node
// gate-replay / gate-explain (c25): offline replay of the gatekeeper decision over a labelled oracle. No OpenCode, no network:
// classifier verdicts come from a recorded fixture (one JSON line per call: {id, model, ms, text|error}).
//   build   --v1 <c24-route-oracle.jsonl> --repo <repo root> --chat <chat-rows.jsonl> --out <oracle-v2.jsonl>
//   job     --oracle <oracle-v2.jsonl> --model <provider/model> --out <fixture.jsonl> --job <job.json>   (input for the live capture rig)
//   replay  --oracle <oracle-v2.jsonl> [--fixture <fixture.jsonl>]... [--json]                           (no fixture = heuristics only)
//   explain "<message>" [--verdict "d=e rw=0 c=0.9"] [--prev harness]
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import * as core from "../plugins/gate-core.mjs"

const { RESPONSE, HARNESS } = core
// route labels of stored rows written before the rename (`weak-direct`, `harness`) are mapped on read
const oldRoutes = row => { for (const key of ["route", "route_v1", "route_read", "route_3", "prev", "want", "got"]) if (typeof row?.[key] === "string") row[key] = core.normRoute(row[key]); return row }
export const jsonl = path => readFileSync(path, "utf8").split("\n").filter(line => line.trim()).map(line => oldRoutes(JSON.parse(line)))
const flag = (argv, name, all = false) => {
  const values = argv.flatMap((arg, index) => arg === `--${name}` ? [argv[index + 1]] : [])
  return all ? values : values[0]
}

const findTask = (root, id) => {
  const stack = [join(root, "bench")]
  while (stack.length) {
    const dir = stack.pop()
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    if (entries.some(entry => entry.name === id && entry.isDirectory()) && existsSync(join(dir, id, "task.md"))) return join(dir, id, "task.md")
    for (const entry of entries) if (entry.isDirectory() && !["repo", "tests", "solution", "naive", "node_modules"].includes(entry.name)) stack.push(join(dir, entry.name))
  }
}

// oracle v2 = the 62 c24 rows with their message text and Q2 labels + chat-like rows.
// Q2 (2026-12-11): the weak route has no tools → every bench task (files in a repo, answer written to a file) is rw=1 →
// harness. `route_v1` keeps the c24 label for comparison. Binary gate (2026-12-12): the old `strong-self` label is
// gone — medium rows → weak-direct, hard rows → harness (= strong); the old label stays in `route_3`.
const two = row => row.route_oracle === "strong-self" ? (row.difficulty === "hard" ? HARNESS : RESPONSE) : row.route_oracle
export const buildOracle = ({ v1, repo, chat }) => {
  const rows = []
  for (const row of jsonl(v1)) {
    const path = findTask(repo, row.task_id)
    const synthetic = /no files\/tools:\s*(.+)$/.exec(row.basis ?? "")?.[1]
    const text = path ? readFileSync(path, "utf8").trim() : synthetic
    if (!text) throw new Error(`no text for ${row.task_id}`)
    const rw = path ? 1 : 0
    rows.push({ id: row.task_id, src: "c24-v1", split: /holdout/.test(row.split) ? "holdout" : "train", lang: /[а-яё]/i.test(text) ? "ru" : "en", text, attach: 0,
      needs_rw: rw, difficulty: { trivial: "l", easy: "l", medium: "m", hard: "h" }[row.difficulty] ?? "m", route: rw ? HARNESS : two(row), route_v1: two(row) })
  }
  return [...rows, ...jsonl(chat)]
}

const context = row => ({ prev: row.prev ? { route: row.prev } : undefined, files: row.attach ? [{ name: "attachment" }] : [] })
export const promptFor = row => core.attentionPrompt(row.text, { prevRoute: row.prev ?? null, attach: Boolean(row.attach) })

// One fixture row → what the live adapter would have returned: error / lost 2 s race / unparseable → fail → harness.
export const fromFixture = (call, timeoutMs = core.DEFAULTS.timeoutMs) => {
  if (!call) return { verdict: null, fail: "disabled" }
  if (call.error) return { verdict: null, fail: "error" }
  if (call.ms > timeoutMs) return { verdict: null, fail: "timeout" }
  const verdict = core.parseVerdict(call.text)
  return verdict ? { verdict } : { verdict: null, fail: "parse" }
}

const pct = (values, p) => {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b), k = (sorted.length - 1) * p, lo = Math.floor(k), hi = Math.min(lo + 1, sorted.length - 1)
  return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (k - lo))
}

// calls = Map(id → fixture row) or null for heuristics only
export const replay = (rows, calls, { label = "route" } = {}) => {
  const out = []
  for (const row of rows) {
    const ctx = context(row)
    let got
    if (calls) {
      // The fixtures were recorded by a prompt with no `control` label: for a message that names the loop the recorded
      // verdict says nothing about today's classifier → replayed as "no verdict" (strong), never as a stale "easy".
      const stale = core.features(row.text).loopWord
      const { verdict, fail } = stale ? { verdict: null, fail: "stale" } : fromFixture(calls.get(row.id))
      got = core.routeText(row.text, verdict, { fail, ...ctx })
    } else got = core.routeHeuristic(row.text, ctx)
    out.push({ id: row.id, want: row[label], got: got.route, rw: row.needs_rw, source: got.source, reasons: got.reasons ?? [], text: row.text })
  }
  const stats = core.confusion(out)
  const used = calls ? rows.map(row => calls.get(row.id)).filter(Boolean) : []
  const ms = used.filter(call => !call.error).map(call => call.ms)
  return { ...stats, rows: out, fallback: out.filter(row => row.source.startsWith("fallback:")).length,
    latency: calls ? { n: used.length, errors: used.filter(call => call.error).length, parsed: used.filter(call => core.parseVerdict(call.text)).length,
      p50: pct(ms, 0.5), p95: pct(ms, 0.95), over2s: ms.filter(value => value > 2000).length } : null }
}

const show = (name, result) => {
  const m = result.matrix, f = value => value === null ? "—" : `${(value * 100).toFixed(1)}%`
  console.log(`\n## ${name}  (n=${result.total})`)
  console.log(`agreement ${result.agree}/${result.total} = ${f(result.agreement)} | unsafe(strong→weak) ${result.unsafe} | file(rw=1)→weak ${result.fileToWeak}/${result.rwRows} | recall weak ${f(result.recallWeak)} strong ${f(result.recallHarness)} | fallback ${result.fallback}`)
  console.log(`want\\got      weak  strong`)
  for (const want of [RESPONSE, HARNESS]) console.log(`${want.padEnd(12)} ${String(m[want][RESPONSE]).padStart(5)} ${String(m[want][HARNESS]).padStart(7)}`)
  if (result.latency) console.log(`classifier calls ${result.latency.n}: parsed ${result.latency.parsed}, errors ${result.latency.errors}, p50 ${result.latency.p50} ms, p95 ${result.latency.p95} ms, over 2 s ${result.latency.over2s}`)
}

const subsets = rows => ({
  "v1 rows, c24 labels (pre-Q2)": [rows.filter(row => row.src === "c24-v1"), "route_v1"],
  "v1 rows, Q2 labels": [rows.filter(row => row.src === "c24-v1"), "route"],
  "chat rows, train": [rows.filter(row => row.src !== "c24-v1" && row.split === "train"), "route"],
  "chat rows, holdout": [rows.filter(row => row.src !== "c24-v1" && row.split === "holdout"), "route"],
  "oracle v2, all rows": [rows, "route"],
})

const main = (argv) => {
  const [command, ...rest] = argv
  if (command === "build") {
    const rows = buildOracle({ v1: flag(rest, "v1"), repo: flag(rest, "repo"), chat: flag(rest, "chat") })
    writeFileSync(flag(rest, "out"), rows.map(row => JSON.stringify(row)).join("\n") + "\n")
    const count = {}
    for (const row of rows) count[`${row.route}/${row.split}`] = (count[`${row.route}/${row.split}`] ?? 0) + 1
    console.log(`oracle v2: ${rows.length} rows`, count)
  } else if (command === "job") {
    const rows = jsonl(flag(rest, "oracle"))
    const job = { kind: "classify", model: flag(rest, "model"), out: flag(rest, "out"), abortMs: 20000, rows: rows.map(row => ({ id: row.id, prompt: promptFor(row) })) }
    writeFileSync(flag(rest, "job"), JSON.stringify(job))
    console.log(`job: ${job.rows.length} prompts for ${job.model} → ${job.out}`)
  } else if (command === "replay") {
    const rows = jsonl(flag(rest, "oracle"))
    const fixtures = flag(rest, "fixture", true)
    const results = {}
    const runs = [["heuristics only (no model)", null], ...fixtures.map(path => {
      const calls = jsonl(path)
      return [`${calls[0]?.model ?? path}`, new Map(calls.map(call => [call.id, call]))]
    })]
    for (const [name, calls] of runs) {
      console.log(`\n# ${name}`)
      results[name] = {}
      for (const [subset, [part, label]] of Object.entries(subsets(rows))) {
        const result = replay(part, calls, { label })
        results[name][subset] = result
        show(subset, result)
        if (rest.includes("--misses")) for (const row of result.rows.filter(row => row.want !== row.got))
          console.log(`   miss ${row.id}: want ${row.want} got ${row.got} [${row.source}; ${row.reasons.join(",")}] ${JSON.stringify(row.text.slice(0, 70))}`)
      }
    }
    if (flag(rest, "json")) writeFileSync(flag(rest, "json"), JSON.stringify(results, (key, value) => key === "rows" ? undefined : value, 1))
  } else if (command === "explain") {
    const text = rest[0] ?? ""
    const verdictText = flag(rest, "verdict"), prev = flag(rest, "prev")
    const options = { prev: prev ? { route: prev } : undefined }
    const out = verdictText ? core.routeText(text, core.parseVerdict(verdictText), { ...options, fail: core.parseVerdict(verdictText) ? undefined : "parse" }) : core.routeHeuristic(text, options)
    console.log(JSON.stringify({ route: out.route, source: out.source, reasons: out.reasons, hard: out.hard, heuristic: out.h,
      features: Object.fromEntries(Object.entries(out.f).filter(([, value]) => value)), prompt: core.attentionPrompt(text, { prevRoute: prev }) }, null, 1))
  } else {
    console.error("usage: gate-replay.mjs build|job|replay|explain … (see the file header)")
    process.exitCode = 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))
