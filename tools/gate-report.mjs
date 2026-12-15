#!/usr/bin/env node
// Weekly gate efficiency report from the decision journal (read-only, no model calls).
// Usage: node harness/tools/gate-report.mjs [decisions.jsonl] [--days N]
// Default journal: ~/.local/state/opencode/gate/decisions.jsonl, window: last 7 days
// counted back from the newest row. Prints markdown tables: route/source mix,
// classifier-confidence buckets (model source only), heuristic flips (a sure q/e/rw<1
// verdict sent deep), busy share, weak escalations/caps, outcome wall by route, and
// complaint-proxy rate (next human message in the session matching complaint wording).
// Token share is not in the journal (outcome rows carry wallMs only) — reported as n/a.
//
// 2026-12-13 systemic extension (gate-systemic-20261213): per-layer reason counts with
// sole-cause counterfactuals, no-verdict breakdown (the classifier blind spot), outcome
// completeness, wall by route x source, duplicate-resend proxy, and v2-ready readers:
// a decision row may carry its outcome inline (`end`/`wallMs`/`outcome:{...}`) and token
// counts (`tokens:{input,output,cacheRead,cacheWrite}` on the decision or outcome row);
// when present they are summed by route, when absent the section stays honestly n/a.
// c26 P2: also prints confSrc mix, shadowVerdict coverage of hard/no-verdict rows, and the outcome-loss line.
// This tool never writes the journal and never calls a model.
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const args = process.argv.slice(2)
const daysArg = args.indexOf("--days")
const days = daysArg >= 0 ? Number(args[daysArg + 1]) || 7 : 7
const path = args.find(a => !a.startsWith("--") && a !== args[daysArg + 1])
  ?? join(homedir(), ".local", "state", "opencode", "gate", "decisions.jsonl")

const rows = readFileSync(path, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l))
const newest = Math.max(...rows.map(r => r.ts ?? 0))
const win = rows.filter(r => (r.ts ?? 0) >= newest - days * 864e5)
const dec = win.filter(r => r.at === "decision")
const count = (list, key) => {
  const m = new Map()
  for (const r of list) { const k = key(r); m.set(k, (m.get(k) ?? 0) + 1) }
  return [...m.entries()].sort((a, b) => b[1] - a[1])
}
const pct = (n, d) => d ? `${(100 * n / d).toFixed(1)}%` : "n/a"
const median = a => {
  if (!a.length) return null
  const s = [...a].sort((x, y) => x - y)
  return (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) / 1000
}

// outcome join: legacy separate rows (at=outcome, keyed by decision id) and v2 inline fields
const outcomes = new Map(win.filter(r => r.at === "outcome").map(r => [r.id, r]))
for (const r of dec) {
  const inline = r.outcome ?? (r.end ? { end: r.end, wallMs: r.wallMs } : null)
  if (inline && !outcomes.has(r.id)) outcomes.set(r.id, { id: r.id, ...inline })
}
const tokensOf = r => r?.tokens ?? outcomes.get(r.id)?.tokens ?? null
const weakOk = r => {
  const v = r.verdict ?? {}
  return v.k === "q" && v.d === "e" && v.rw !== 1 && (v.c ?? 0) >= 0.8 && !r.features?.attach && !r.features?.followup
}
const flips = dec.filter(r => r.route === "deep" && weakOk(r))
const escalations = win.filter(r => r.at === "escalate").length
const weakCaps = win.filter(r => r.at === "weak-cap").length
const noise = win.filter(r => r.at === "auto-entry").length

const COMPLAINT = /это глубина|я про отклик|неправильно|не то|ты не понял/i
const bySession = new Map()
for (const r of dec) {
  if (!bySession.has(r.sessionID)) bySession.set(r.sessionID, [])
  bySession.get(r.sessionID).push(r)
}
let complaints = 0, resends = 0, directReasks = 0
for (const list of bySession.values()) {
  for (let i = 1; i < list.length; i++) {
    if (COMPLAINT.test(list[i].text ?? "")) complaints++
    const prev = list[i - 1], cur = list[i]
    if ((cur.text ?? "").slice(0, 80) && (cur.text ?? "").slice(0, 80) === (prev.text ?? "").slice(0, 80)) resends++
    if (prev.route === "direct" && (COMPLAINT.test(cur.text ?? "") || (cur.text ?? "").slice(0, 80) === (prev.text ?? "").slice(0, 80))) directReasks++
  }
}

const wall = route => dec
  .filter(r => r.route === route && outcomes.get(r.id)?.end === "succeeded")
  .map(r => outcomes.get(r.id).wallMs)
  .filter(v => typeof v === "number")
const confBucket = c => c >= 0.9 ? ">=0.90" : c >= 0.8 ? "0.80-0.90" : c >= 0.6 ? "0.60-0.80" : "<0.60"

// ---- systemic layers (2026-12-13) ----
const noVerdict = dec.filter(r => !r.verdict)
const reasonCounts = count(dec.flatMap(r => (r.reasons ?? []).map(x => ({ x, sole: (r.reasons ?? []).length === 1 }))), r => r.x)
const soleCounts = count(dec.filter(r => (r.reasons ?? []).length === 1), r => r.reasons[0])
const flipsIfRemoved = drop => dec.filter(r => r.source === "model" && r.route === "deep"
  && (r.reasons ?? []).length && !(r.reasons ?? []).filter(x => !drop(x)).length).length
const heurFlips = flipsIfRemoved(x => x.startsWith("heuristic"))
const tauFlips = flipsIfRemoved(x => x === "low-confidence")
const tau06Candidates = dec.filter(r => r.source === "model" && (r.verdict?.c ?? 0) >= 0.6 && (r.verdict?.c ?? 0) < 0.8).length
const noOutcome = dec.filter(r => !outcomes.has(r.id))
const endCounts = count(dec, r => outcomes.get(r.id)?.end ?? "NO-OUTCOME")
// journal-v2 (c26 P2): confSrc printed/stored on the row, legacy rows derive it (verdict → classifier, else source);
// shadowVerdict audit rows (at=shadow-verdict) or an inline decision field cover the hard/no-verdict blind spot
const shadowRows = win.filter(r => r.at === "shadow-verdict")
const shadowById = new Map(shadowRows.map(r => [r.id, r]))
const confSrcOf = r => r.confSrc ?? (r.verdict ? "classifier" : r.source)
const hardNoVerdict = dec.filter(r => !r.verdict && r.source !== "rule:trivial")
const shadowCovered = hardNoVerdict.filter(r => shadowById.has(r.id) || r.shadowVerdict)
// Widened-question share (2026-12-14): applied decisions that reached Response only through the
// question widening (layer=question-widen). Withdrawal bar mirrors NOV_WITHDRAW (gate-core.mjs
// WIDEN_WITHDRAW, loop/PLAN.md): trailing window (default 7d), minimum 20 applied widened
// messages; hand-over share >30% OR complaint share >10% → withdraw the widening. Hand-overs =
// `escalate` rows joined by id; complaints = complaint-worded next human decision in the session
// after an applied widened decision (same proxy as directReasks above, restricted to widened).
const WIDEN_WITHDRAW = { windowDays: 7, minMsgs: 20, hopShareMax: 0.3, complaintShareMax: 0.1 }
const widenedApplied = dec.filter(r => r.layer === "question-widen" && r.route === "direct" && r.applied === true)
const widenedIds = new Set(widenedApplied.map(r => r.id))
const widenedHops = win.filter(r => r.at === "escalate" && widenedIds.has(r.id)).length
let widenedComplaints = 0
for (const list of bySession.values()) {
  for (let i = 0; i < list.length - 1; i++) {
    if (widenedIds.has(list[i].id) && COMPLAINT.test(list[i + 1].text ?? "")) widenedComplaints++
  }
}
const widenedHopShare = widenedApplied.length ? widenedHops / widenedApplied.length : 0
const widenedComplaintShare = widenedApplied.length ? widenedComplaints / widenedApplied.length : 0
const widenedState = widenedApplied.length < WIDEN_WITHDRAW.minMsgs ? "below-min (nothing concluded)"
  : widenedHopShare > WIDEN_WITHDRAW.hopShareMax ? "WITHDRAW (hand-over share)"
  : widenedComplaintShare > WIDEN_WITHDRAW.complaintShareMax ? "WITHDRAW (complaint share)" : "within-limits"

// Response web lookup (TinyFish via ctx_execute): ledger response-web marks the Decision turn; measures
// are the [[deeper]] hand-over rate and Response tokens on those web turns.
const webIds = new Set(win.filter(r => r.at === "response-web").map(r => r.id))
const webDec = dec.filter(r => webIds.has(r.id) && r.route === "direct")
const webHops = win.filter(r => r.at === "escalate" && webIds.has(r.id)).length
const webTokens = webDec.reduce((sum, r) => {
  const t = tokensOf(r) || {}
  return sum + (t.input ?? t.in ?? 0) + (t.output ?? t.out ?? 0) + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0)
}, 0)
const webHasTokens = webDec.some(r => tokensOf(r))

const wallGroups = new Map()
for (const r of dec) {
  const o = outcomes.get(r.id)
  if (o?.end !== "succeeded" || typeof o.wallMs !== "number") continue
  const k = `${r.route} / ${r.source}`
  if (!wallGroups.has(k)) wallGroups.set(k, [])
  wallGroups.get(k).push(o.wallMs)
}

let tokenLine = "n/a (no token counts on decision/outcome rows)"
const tokRows = dec.map(r => ({ r, t: tokensOf(r) })).filter(x => x.t)
if (tokRows.length) {
  const sum = tst => tokRows.filter(x => tst(x.r)).reduce((a, x) => a + (x.t.input ?? x.t.in ?? 0) + (x.t.output ?? x.t.out ?? 0) + (x.t.cacheRead ?? 0) + (x.t.cacheWrite ?? 0), 0)
  const tot = sum(() => true), deep = sum(r => r.route === "deep")
  tokenLine = `${tot} total tokens on ${tokRows.length}/${dec.length} decisions; deep share ${pct(deep, tot)} (by summed token fields present)`
}

console.log(`# Gate report — last ${days}d (journal ${path})`)
console.log(`rows=${win.length} decisions=${dec.length} window=${new Date(newest - days * 864e5).toISOString().slice(0, 10)}..${new Date(newest).toISOString().slice(0, 10)}`)
console.log(`\n## Route x source`)
for (const [k, n] of count(dec, r => `${r.route} / ${r.source}`)) console.log(`- ${k}: ${n} (${pct(n, dec.length)})`)
console.log(`\n## Layers: reasons (all) and sole-cause reasons`)
for (const [k, n] of reasonCounts) console.log(`- reason ${k}: ${n}`)
for (const [k, n] of soleCounts) console.log(`- sole-cause ${k}: ${n}`)
console.log(`- counterfactual: removing heuristic-* reasons flips ${heurFlips} model-deep to direct`)
console.log(`- counterfactual: removing low-confidence flips ${tauFlips} model-deep to direct (tau 0.8->0.6 affects ${tau06Candidates} model verdicts in [0.6,0.8); flips only where low-confidence is sole reason)`)
console.log(`\n## No-verdict decisions (classifier never ran or failed)`)
console.log(`- no-verdict: ${noVerdict.length} (${pct(noVerdict.length, dec.length)})`)
for (const [k, n] of count(noVerdict, r => `${r.route} / ${r.source} / fail=${r.classifier?.fail ?? "none"}`)) console.log(`- ${k}: ${n}`)
console.log(`\n## Outcome completeness`)
for (const [k, n] of endCounts) console.log(`- end=${k}: ${n} (${pct(n, dec.length)})`)
console.log(`- no-outcome by source:`)
for (const [k, n] of count(noOutcome, r => r.source)) console.log(`  - ${k}: ${n}`)
console.log(`\n## Journal v2`)
for (const [k, n] of count(dec, r => confSrcOf(r))) console.log(`- confSrc ${k}: ${n} (${pct(n, dec.length)})`)
console.log(`- shadowVerdict: ${shadowRows.length} shadow rows; hard/no-verdict coverage ${shadowCovered.length}/${hardNoVerdict.length}`)
console.log(`- outcome-loss: ${noOutcome.length} (${pct(noOutcome.length, dec.length)})`)
console.log(`\n## Model-source confidence buckets`)
for (const [k, n] of count(dec.filter(r => r.source === "model"), r => `${confBucket(r.conf ?? 0)} → ${r.route}`)) console.log(`- ${k}: ${n}`)
console.log(`\n## Misroute proxies`)
console.log(`- sure-question flips to deep (weakOk but deep): ${flips.length} (${pct(flips.length, dec.filter(r => r.route === "deep").length)} of deep)`)
for (const r of flips) console.log(`  - reasons=${(r.reasons ?? []).join(",")} text=${JSON.stringify((r.text ?? "").slice(0, 80))}`)
console.log(`- weak escalations: ${escalations}; weak caps: ${weakCaps}`)
console.log(`- complaint-worded followups: ${complaints}`)
console.log(`- duplicate resends (same text prefix as previous decision in session): ${resends}`)
console.log(`- direct followed by complaint/duplicate re-ask: ${directReasks} (of ${dec.filter(r => r.route === "direct").length} direct)`)
console.log(`- widened-question (layer=question-widen, applied direct): ${widenedApplied.length} (${pct(widenedApplied.length, dec.length)} of decisions); hand-overs ${widenedHops} (${pct(widenedHops, widenedApplied.length)}), complaints ${widenedComplaints} (${pct(widenedComplaints, widenedApplied.length)}); withdrawal bar 7d/min ${WIDEN_WITHDRAW.minMsgs}/hop>${WIDEN_WITHDRAW.hopShareMax * 100}%/complaint>${WIDEN_WITHDRAW.complaintShareMax * 100}% → ${widenedState}`)
console.log(`- response-web (TinyFish via ctx_execute): ${webDec.length} web turns; hand-overs ${webHops} (${pct(webHops, webDec.length)}); Response tokens ${webHasTokens ? webTokens : "n/a (no token counts on decision/outcome rows)"}`)
console.log(`- housekeeping noise rows (auto-entry): ${noise} (${pct(noise, win.length)} of rows)`)
console.log(`\n## Wall (succeeded outcomes only, median seconds)`)
console.log(`- direct: ${median(wall("direct"))}s (n=${wall("direct").length})`)
console.log(`- deep: ${median(wall("deep"))}s (n=${wall("deep").length})`)
for (const [k, v] of [...wallGroups.entries()].sort((a, b) => b[1].length - a[1].length)) console.log(`- ${k}: median ${median(v)}s (n=${v.length})`)
console.log(`\n## Not in journal`)
console.log(`- strong-token share: ${tokenLine}`)
