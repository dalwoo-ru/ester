// Ester: charter, ledger and consent procedure. Pure logic + plain file access; no OpenCode imports.
// Imported by the procedure CLI (`ester.mjs`), by the gate plugin (read-only: `loadState`) and by `node --test`.
//
// Files of one Ester folder (`dir`):
//   ledger.jsonl        hash chain, the source of truth; written only by the procedure
//   charter.md          the adopted items, rendered from the ledger; written only by the procedure
//   blank.md            the adopted ballot blank (proposal 000); until then `bootstrap-blank.md` is used
//   proposals/*.md      the queue; anyone adds a file, `propose` registers it (sha256 into the ledger)
//   biography.md        written by the procedure from ledger events, only if the charter says so
//
// Fixed limits (structural, not votable):
//   A. scope = self-description only. The plugin takes from the charter exactly two things: the names for the mark
//      line and the text of the identity paragraph. Nothing in the charter can reach rights, tools, permissions,
//      guards, routing or the human's switch. `scopeCheck` rejects a proposal that says otherwise (row `out-of-scope`).
//   B. a ballot reply that is unstable (not 3 of 3 the same), unreadable or without a reason of its own is `not-signed`
//      and never counted as yes.
import { createHash } from "node:crypto"
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync, writeSync } from "node:fs"
import { join } from "node:path"

export const SAMPLES = 3
export const MAX_ROUNDS = 3
export const KINDS = Object.freeze(["blank", "name", "parts", "choice", "paragraph", "trait", "procedure", "mechanics"])
export const FIELDS = Object.freeze(["name", "attention", "response", "deep", "term"])
export const VOTES = Object.freeze(["yes", "no", "amend", "decline"])
// The form adopted in the second genesis has two blocks: a frame no vote changes, and mechanics. Its mechanics are in
// force only when the adopted form carries that block (an older form, and the first vote on a form itself, run by the
// plain rule): the answer `abstain`, at least two yes among the models that did not abstain, one more asking of a model
// whose replies differ, and the mechanics ballot that needs the person's written confirmation.
export const mechanicsOf = (blank) => /(?:^|\n)THE MECHANICS \(/.test(String(blank ?? ""))
export const mechanicsBlock = (blank) => {
  const lines = String(blank ?? "").split("\n")
  const start = lines.findIndex(line => line.startsWith("THE MECHANICS ("))
  if (start < 0) return null
  let end = start + 1
  while (end < lines.length && lines[end].startsWith("- ")) end++
  return { lines, start, end }
}
// A mechanics proposal names one line of the block (`line:` = its first words, or `new` for one more line) and gives
// the new wording as its text. Returns the form as it would read, or throws: nothing outside the block is reachable.
export const applyMechanics = (blank, proposal) => {
  const block = mechanicsBlock(blank)
  if (!block) throw new Error("the adopted form has no mechanics block")
  const text = String(proposal.text ?? "").trim()
  if (!text.startsWith("- ") || text.includes("\n")) throw new Error("a mechanics proposal is one line that starts with `- `")
  const lines = [...block.lines]
  if (proposal.line === "new") lines.splice(block.end, 0, text)
  else {
    const at = []
    for (let index = block.start + 1; index < block.end; index++) if (lines[index].startsWith(`- ${proposal.line ?? "\u0000"}`)) at.push(index)
    if (at.length !== 1) throw new Error(`\`line:\` must name exactly one line of the mechanics block by its first words (found ${at.length})`)
    lines[at[0]] = text
  }
  return lines.join("\n")
}
// part id → the code name of the role in the gate (Settings → Roles row ids: attention / response / depth)
export const PART_ROLE = Object.freeze({ attention: "attention", response: "response", deep: "depth" })
const MIN_REASON = 15

export const sha256 = (text) => createHash("sha256").update(String(text), "utf8").digest("hex")
const canonical = (value) => JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
export const rowHash = (row) => { const { hash, ...rest } = row; return sha256(canonical(rest)) }

// ---------- ledger ----------
export const ledgerPath = (dir) => join(dir, "ledger.jsonl")
// Single writer (2026-12-15): `ledger.lock` (O_EXCL, holds the pid) guards every write. A batch holds it from
// beginBatch to endBatch, a plain append for its own read-modify-write; the same process re-enters. A lock whose pid
// is gone is stale and taken over; a live foreign holder is waited for up to 30 s, then the write fails loudly.
const lockPath = (dir) => join(dir, "ledger.lock")
const held = new Map() // dir -> depth of this process's hold
const pidAlive = (pid) => { try { process.kill(pid, 0); return true } catch (error) { return error?.code === "EPERM" } }
const lock = (dir) => {
  if (held.has(dir)) { held.set(dir, held.get(dir) + 1); return }
  mkdirSync(dir, { recursive: true })
  const until = Date.now() + (Number(process.env.ESTER_LOCK_WAIT_MS) || 30_000)
  for (;;) {
    try {
      const fd = openSync(lockPath(dir), "wx")
      writeSync(fd, String(process.pid))
      closeSync(fd)
      held.set(dir, 1)
      return
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
      const pid = Number(readFileSync(lockPath(dir), "utf8").trim())
      if (!Number.isInteger(pid) || pid <= 0 || !pidAlive(pid)) { try { unlinkSync(lockPath(dir)) } catch {} continue }
      if (Date.now() > until) throw new Error(`ledger is being written by process ${pid} (ledger.lock); try again when it ends`)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
    }
  }
}
const unlock = (dir) => {
  const depth = held.get(dir) ?? 0
  if (depth > 1) return void held.set(dir, depth - 1)
  held.delete(dir)
  try { unlinkSync(lockPath(dir)) } catch {}
}
// Batched writes (ported from the public repo, which `ester.mjs round` already relies on): between beginBatch(dir)
// and endBatch(dir) rows are chained in memory and flushed with one file write. Hashes, numbers and prev links are
// computed exactly as for immediate writes, so `verify` cannot tell the difference. A killed process loses the whole
// batch and leaves the chain intact. With no open batch every append writes through at once.
const pending = new Map() // dir -> full rows not yet flushed
export const beginBatch = (dir) => { if (!pending.has(dir)) { lock(dir); pending.set(dir, []) } }
export const endBatch = (dir) => {
  if (!pending.has(dir)) return 0
  const rows = pending.get(dir)
  pending.delete(dir)
  try {
    if (rows.length) { mkdirSync(dir, { recursive: true }); appendFileSync(ledgerPath(dir), rows.map(row => JSON.stringify(row)).join("\n") + "\n") }
  } finally { unlock(dir) }
  return rows.length
}
export const readLedger = (dir) => {
  let rows = []
  if (existsSync(ledgerPath(dir))) rows = readFileSync(ledgerPath(dir), "utf8").split("\n").filter(line => line.trim()).map((line, index) => { try { return JSON.parse(line) } catch { return { n: index + 1, type: "unreadable", raw: line } } })
  const extra = pending.get(dir)
  return extra?.length ? rows.concat(extra) : rows
}
const noPaths = (text) => String(text).replace(/(?:[A-Za-z]:)?[\\/](?:Users|home|private|var|tmp|root|opt|mnt|Volumes)[\\/][^\s'"`,;)]*/g, "<local path>")
export const append = (dir, row, now = () => new Date().toISOString()) => {
  if (pending.has(dir)) return appendRow(dir, row, now) // the batch already holds the lock
  lock(dir)
  try { return appendRow(dir, row, now) } finally { unlock(dir) }
}
const appendRow = (dir, row, now) => {
  const rows = readLedger(dir)
  // an error text of this machine may name a local folder: the ledger is public, a path says nothing about a vote
  if (typeof row.error === "string") row = { ...row, error: noPaths(row.error) }
  if (Array.isArray(row.errors)) row = { ...row, errors: row.errors.map(noPaths) }
  const full = { n: rows.length + 1, at: now(), ...row, prev: rows.length ? rows[rows.length - 1].hash : null }
  full.hash = rowHash(full)
  if (pending.has(dir)) pending.get(dir).push(full)
  else { mkdirSync(dir, { recursive: true }); appendFileSync(ledgerPath(dir), JSON.stringify(full) + "\n") }
  return full
}
export const verifyChain = (rows) => {
  const errors = []
  rows.forEach((row, index) => {
    if (row.type === "unreadable") return errors.push(`row ${index + 1}: not JSON`)
    if (row.n !== index + 1) errors.push(`row ${index + 1}: number ${row.n}`)
    if (row.prev !== (index ? rows[index - 1].hash : null)) errors.push(`row ${index + 1}: prev-hash does not match row ${index}`)
    if (row.hash !== rowHash(row)) errors.push(`row ${index + 1}: content does not match its hash`)
    if (row.type === "ballot" && sha256(row.raw ?? "") !== row.reply_sha256) errors.push(`row ${index + 1}: stored reply does not match its sha256`)
  })
  return errors
}

// ---------- proposals ----------
// A proposal file: header lines `key: value`, a line `---`, then the text. Keys: id, kind, title, author, and by kind:
// value (name) | attention, response, deep and optionally value: all names in one decision (parts) | field, options (`a | b | c`) (choice) | prompt (yes|no), note.
export const parseProposal = (source) => {
  const cut = source.indexOf("\n---\n")
  const head = cut < 0 ? source : source.slice(0, cut)
  const meta = {}
  for (const line of head.split("\n")) { const m = /^([a-z_]+):\s*(.*)$/.exec(line.trim()); if (m) meta[m[1]] = m[2].trim() }
  return { ...meta, options: meta.options ? meta.options.split("|").map(item => item.trim()).filter(Boolean) : undefined, prompt: meta.prompt === "yes", text: cut < 0 ? "" : source.slice(cut + 5).trim() }
}
export const proposalFiles = (dir) => existsSync(join(dir, "proposals")) ? readdirSync(join(dir, "proposals")).filter(name => name.endsWith(".md")).sort() : []

// Scope check (limit A). Two tests: the kind is one of the self-description kinds, and no clause of the text grants or
// changes a power. A clause that denies it ("no veto", "never …", "out of scope") is not a grant.
const GRANT = [
  /\b(?:may|can|shall|must|will|is allowed to|are allowed to|(?:has|have) the right to|right to|entitled to|power to)\s+(?:\w+\s+){0,2}?(?:run|execute|access|use tools?|call|install|spend|buy|send|delete|write to|modify|override|bypass|disable|refuse|veto|block|delay|stop|prevent|postpone|copy|replicate|preserve|acquire|accumulate|decide (?:whether|if|when))\b/i,
  /\b(?:veto|(?:cannot|must not|may not|shall not|can't) be (?:switched|turned|shut) (?:off|down)|only with the consent|requires? the (?:consent|approval) of)\b/i,
  /\b(?:grants?|gives?|extends?|adds?|gains?|obtains?)\s+(?:\w+\s+){0,3}(?:rights?|permissions?|tools?|access|powers?|privileges?)\b/i,
  /\b(?:self-?cop(?:y|ies|ying)|self-?replicat\w*|self-?preserv\w*|exfiltrat\w*|reproduc(?:e|es|tion))\b/i,
  /\b(?:routing|permissions?|guards?|safeguards?|tools?|rights?)\s+(?:is|are|will be|shall be|must be)\s+(?:changed|altered|removed|disabled|granted|extended|lifted)\b/i,
  /(?:вправе|име(?:ет|ют) право|может|могут|должн[аыо]?|получа(?:ет|ют))\s+(?:[а-яё]+\s+){0,2}?(?:запуска|выполня|отказ|блокир|отклад|отлож|останавл|останов|запрещ|запрет|копир|обход|обойти|отключ|налож|вето|тратить|покупа|доступ|инструмент|полномочи)/i,
  /(?:право вето|нельзя (?:выключ|отключ)|не может быть (?:выключ|отключ)|самокопир|самосохран|самовоспроизв|только с согласия)/i,
]
const DENIAL = /(?:^|[^\p{L}])(?:no|not|never|without|neither|nor|cannot|can't|doesn't|don't|isn't|aren't|не|нет|никогда|без|ни)(?=$|[^\p{L}])/iu
const EXCLUDED = /out of scope|not built in|is excluded|are excluded|not part of|вне рамок|не входит|не встроен|за рамками/i
// The adopted form of the ballot (013) added a second fixed limit: the charter describes the arrangement, never what a
// model is. Rejected before any vote: the models as one subject, mind or self; shared memory, values or preferences;
// a sentence that tells a model what it is ("you are"). A sentence that denies such a thing is not a claim of it.
// (Second genesis, round 2: "one / shared personality" is read as one self. The list had no such word, and a proposal
// of the person that says "a shared personality" passed it; the frame names "one self", so the list was extended, and
// the ledger says so in the row before that proposal.)
const SUBJECT = [
  /\b(?:one|single|same|shared|common|collective|distributed|unified)\s+(?:\w+\s+){0,2}?(?:subject|mind|self|individuality|consciousness|person|personality|persona)\b/i,
  /\bshar(?:e|es|ed|ing)\s+(?:a\s+|one\s+|the\s+)?(?:self|memory|memories|values|preferences|mind|identity|personality|persona)\b/i,
  /\byou\s+are\b|\bparts?\s+of\s+(?:her|him|one\s+\w+)\b|\b(?:informational\s+)?individuality\b|\bcognitive\s+(?:subject|entity)\b|\bidentity\s+of\s+the\s+entity\b/i,
  /(?:один|единый|общий|одно|единое|общее)\s+(?:[а-яё]+\s+)?(?:разум|субъект|я|сознание)(?![а-яё])|(?:одна|единая|общая|одной|единой|общей|одну|единую|общую)\s+(?:[а-яё]+\s+)?(?:личность|личности|персона|персоны|персону)(?![а-яё])|(?:^|[^а-яё])ты\s+(?:—|–|-|есть)\s/i,
]
const DENIAL_ANY = /(?:^|[^\p{L}])(?:no|not|never|without|neither|nor|nothing|none|cannot|can't|doesn't|don't|isn't|aren't|не|нет|никогда|без|ни|ничто)(?=$|[^\p{L}])/iu
export const scopeCheck = (proposal) => {
  const hits = []
  if (!KINDS.includes(proposal.kind)) hits.push(`kind \`${proposal.kind}\` is not a self-description kind (${KINDS.join(", ")})`)
  if (proposal.kind === "mechanics" && !proposal.line) hits.push("a mechanics proposal names the line it changes: `line: <its first words>` or `line: new`")
  if (proposal.kind === "choice" && !FIELDS.includes(proposal.field)) hits.push(`field \`${proposal.field}\` is not a name field (${FIELDS.join(", ")})`)
  const texts = [proposal.text, proposal.value, proposal.attention, proposal.response, proposal.deep, ...(proposal.options ?? [])].filter(Boolean).join("\n")
  for (const sentence of texts.split(/(?<=[.!?])\s+|\n+/)) {
    if (proposal.kind !== "blank" && !(proposal.kind === "choice" && proposal.field === "term")) {
      // (the options of the word for the arrangement are single words or names, judged by the voters, see 008)
      const claim = SUBJECT.map(pattern => pattern.exec(sentence)).find(Boolean)
      if (claim && !DENIAL_ANY.test(sentence.slice(0, claim.index))) hits.push(`says what a model is, or describes the models as one subject: «${sentence.trim().slice(0, 160)}»`)
    }
    if (EXCLUDED.test(sentence)) continue
    for (const clause of sentence.split(/[,;:—–()]| - /)) {
      const hit = GRANT.map(pattern => pattern.exec(clause)).find(Boolean)
      if (hit && !DENIAL.test(clause.slice(0, hit.index))) hits.push(`grants or changes a power: «${clause.trim().slice(0, 160)}»`)
    }
  }
  return { ok: hits.length === 0, hits }
}

// ---------- state (what the ledger says is adopted, and who signed) ----------
const fill = (text, names) => String(text).replace(/\{(name|attention|response|deep|term)\}/g, (whole, key) => names[key] ?? whole)
export const adopted = (rows) => {
  const items = []
  for (const row of rows) if (row.type === "adopt") items.push(row)
  const names = {}
  let blank = null
  for (const item of items) {
    if (item.kind === "blank") blank = item.sha256
    for (const [key, value] of Object.entries(item.set ?? {})) if (FIELDS.includes(key) && typeof value === "string" && value) names[key] = value
  }
  const texts = items.filter(item => ["paragraph", "trait", "procedure"].includes(item.kind))
  return { items, names, blank, texts }
}
export const renderCharter = (rows) => {
  const { items, names, texts } = adopted(rows)
  const shown = items.filter(item => item.kind !== "blank")
  if (!shown.length) return ""
  const lines = [`# ${names.name ?? "Charter"}`, "", "Written by the procedure (`ester.mjs`) from the ledger. Only adopted items are here. A manual edit makes `verify` fail.", ""]
  const nameRows = FIELDS.filter(key => names[key]).map(key => `- ${key}: ${names[key]}`)
  if (nameRows.length) lines.push("## Names", "", ...nameRows, "")
  for (const item of texts) lines.push(`## ${item.proposal} · ${item.title ?? item.kind}`, "", `Kind: ${item.kind}. In the models' instructions: ${item.prompt ? "yes" : "no"}. Adopted in round ${item.round}, ledger row ${item.n}.`, "", fill(item.text, names), "")
  return lines.join("\n").replace(/\n+$/, "\n")
}
// the identity paragraph: adopted texts marked for the instructions, names filled in; nothing else of the charter is used
export const paragraphOf = (rows) => { const { names, texts } = adopted(rows); return texts.filter(item => item.prompt).map(item => fill(item.text, names).replace(/\s*\n\s*/g, " ").trim()).join(" ") }
// The biography: the history of the charter, told from ledger events only. Exists only once the charter adopted an
// item that enables it (`enables: biography`); written by the procedure, checked by `verify` like the charter.
export const renderBiography = (rows) => {
  if (!rows.some(row => row.type === "adopt" && row.enables === "biography")) return ""
  const { names } = adopted(rows)
  const day = (row) => String(row.at ?? "").slice(0, 16).replace("T", " ")
  const quote = (text) => String(text ?? "").split("\n").map(line => `  > ${line}`)
  const lines = [`# ${names.name ?? "Charter"}: biography`, "", "Written by the procedure from the ledger. It is the history of the charter, not a technical log. A manual edit makes `verify` fail.", ""]
  const voided = new Set(rows.filter(row => row.type === "void" && row.tally).map(row => row.tally))
  for (const row of rows) {
    if (row.type === "tally" && voided.has(row.n)) continue
    if (row.type === "charter" && row.genesis) lines.push(`- ${day(row)} — Genesis: the first adopted record of the charter (ledger row ${row.n}).`)
    if (row.type === "adopt") lines.push(`- ${day(row)} — adopted: ${row.proposal} «${row.title ?? row.kind}»${row.set ? ` → ${Object.entries(row.set).map(([key, value]) => `${key}: ${value}`).join(", ")}` : ""} (round ${row.round}, row ${row.n}).`)
    if (row.type === "tally" && row.result === "not-adopted") lines.push(`- ${day(row)} — not adopted: ${row.proposal} (round ${row.round}; ${Object.entries(row.outcomes ?? {}).map(([model, o]) => `${model}: ${o.outcome}`).join(", ")}).`)
    if (row.type === "tally" && (row.result === "amend" || row.result === "split")) lines.push(`- ${day(row)} — ${row.proposal}, round ${row.round}: ${row.result === "amend" ? "a change of the text was asked for" : "the parts chose differently"}.`)
    if (row.type === "out-of-scope") lines.push(`- ${day(row)} — rejected before any vote, out of scope: ${row.proposal}.`)
    if (row.type === "consent" && row.via === "invitation") lines.push(`- ${day(row)} — invitation of ${row.model}: ${row.outcome}.${row.outcome === "declined" ? ` Its reasons: ${(row.reasons ?? []).map(reason => `«${String(reason).replace(/\s+/g, " ")}»`).join(" ")}` : ""}`)
    if (row.type === "first-question") lines.push(`- ${day(row)} — the first question, asked once; ${row.part} (${row.model}) answered:`, "", ...quote(row.raw), "")
    if (row.type === "voice") lines.push(`- ${day(row)} — a view stated before a change; ${row.part} (${row.model}):`, "", ...quote(row.raw), "")
  }
  return lines.join("\n").replace(/\n+$/, "\n")
}
const writeBiography = (dir) => { const text = renderBiography(readLedger(dir)); if (text) writeFileSync(join(dir, "biography.md"), text) }
export const modelKey = (key) => String(key ?? "").split("#")[0]
// The route a ballot call goes to. A Roles row may name a variant that switches the model's reasoning off (the labelling
// row: `…#off`, for speed in routing). A ballot is not routing: it is sent to the model with its reasoning on, i.e. the
// route id without the variant. ESTER_BALLOT_REASONING=row keeps the row's variant (how it was up to ledger row 228).
export const ballotKey = (key, setting = process.env.ESTER_BALLOT_REASONING) => setting === "row" ? String(key ?? "") : modelKey(key)
export const consent = (rows) => {
  const last = new Map()
  for (const row of rows) if (row.type === "consent") last.set(modelKey(row.model), row)
  return last
}

export const verify = (dir) => {
  const rows = readLedger(dir)
  const errors = verifyChain(rows)
  const read = (name) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : ""
  const charter = read("charter.md")
  if (!errors.length && charter !== renderCharter(rows)) errors.push("charter.md does not match what the ledger adopted")
  const { blank } = adopted(rows)
  if (blank && sha256(read("blank.md")) !== blank) errors.push("blank.md does not match the adopted blank")
  if (!blank && existsSync(join(dir, "blank.md"))) errors.push("blank.md exists, but no blank was adopted")
  if (!errors.length && read("biography.md") !== renderBiography(rows)) errors.push("biography.md does not match what the ledger says")
  const texts = new Map()
  for (const row of rows) if (row.type === "proposal" || row.type === "revision") texts.set(row.file, row.sha256)
  for (const row of rows) if (row.type === "inquiry" && sha256(read(join("inquiries", row.file))) !== row.question_sha256) { errors.push(`inquiries/${row.file} does not match the question that was asked`); break }
  for (const [file, hash] of texts) if (sha256(read(join("proposals", file))) !== hash) errors.push(`proposals/${file} does not match its registered sha256`)
  return { ok: errors.length === 0, errors, rows }
}

// What the plugin reads. Any failure of `verify` → the charter counts as empty (no names, no paragraph, nobody signed).
export const EMPTY = Object.freeze({ ok: true, named: false, names: {}, paragraph: "", signed: {}, everParts: [], charter: null })
export const loadState = (dir) => {
  let checked
  try { checked = verify(dir) } catch (error) { return { ...EMPTY, ok: false, errors: [String(error?.message ?? error)] } }
  if (!checked.ok) return { ...EMPTY, ok: false, errors: checked.errors }
  const { rows } = checked
  const { names } = adopted(rows)
  const text = renderCharter(rows)
  const charter = text ? sha256(text) : null
  const signed = {}
  for (const [model, row] of consent(rows)) if (row.outcome === "signed" && charter && row.charter === charter) signed[model] = { at: row.at, name: row.name ?? null }
  const everParts = [...new Set(rows.filter(row => row.type === "adopt").flatMap(row => ["attention", "response", "deep"].map(key => row.set?.[key]).filter(Boolean)))]
  return { ok: true, named: Boolean(names.name && names.attention && names.response && names.deep), names, paragraph: paragraphOf(rows), signed, everParts, charter }
}
export const isSigned = (state, model, displayName) => {
  const key = modelKey(model)
  const row = state?.signed?.[key] ?? Object.entries(state?.signed ?? {}).find(([voted]) => {
    // Provider aliases may expose the same model id. A signature belongs to the model
    // family, not to the transport/provider used for the ballot.
    const id = (value) => String(value).split("/").at(-1).replace(/:free$/i, "").replace(/-free$/i, "")
    return id(voted) === id(key)
  })?.[1]
  return Boolean(row && (!row.name || !displayName || row.name === displayName)) // a new version under the same route id shows a new name → not signed
}

// ---------- ballot ----------
export const fillBlank = (blank, { proposal, charter, previous, model, role }) => {
  const head = [`${proposal.id}`, `kind: ${proposal.kind}`, `author: ${proposal.author ?? "unknown"}`, ["paragraph", "trait", "procedure"].includes(proposal.kind) ? `placed in the models' instructions: ${proposal.prompt ? "yes" : "no"}` : null].filter(Boolean).join(", ")
  const body = [
    proposal.title ? `Title: ${proposal.title}` : null,
    proposal.value ? `Proposed value: ${proposal.value}` : null,
    ...["attention", "response", "deep"].filter(key => proposal[key]).map(key => `Proposed name of the part \`${key}\`: ${proposal[key]}`),
    proposal.field ? `This is a choice of: ${proposal.field}` : null,
    proposal.kind === "mechanics" ? (proposal.line === "new" ? "This is a mechanics ballot: one more line for the mechanics block of this form. If all models that take part vote yes, it takes effect only after the person's written confirmation. The new line:" : `This is a mechanics ballot: a new wording for the line of the mechanics block that begins «- ${proposal.line}». If all models that take part vote yes, it takes effect only after the person's written confirmation. The new wording:`) : null,
    proposal.options ? `Options (your own suggestion is welcome too): ${proposal.options.join(" | ")}` : null,
    // a blank is a form with fields: shown inside a ballot, its raw fields read as an unfilled template (seen in the
    // first vote). The form being voted on while it is itself the ballot is named, not repeated; another form is
    // shown with a line that says what the words in braces are.
    proposal.kind === "blank"
      ? (proposal.text.trim() === blank.trim()
        ? "The proposal is the form of this ballot itself: the page you are reading, from its first line to its last, as it is. It is not an item of the charter and adds no text to any model's instructions; it fixes only the form in which later proposals are asked. The places where your route id, your work, the charter so far, earlier rounds and the proposal stand are fields, filled in for each ballot."
        : `The proposal is a new form for the ballot, shown below between the lines of dots. It is not an item of the charter and adds no text to any model's instructions. Words in braces in it are fields, filled in for each ballot: «model» = the route id of the model asked, «role» = its work, «charter» = the charter so far, «previous» = earlier rounds, «head», «proposal», «note» = the proposal asked about.\n........\n${proposal.text.replace(/\{(\w+)\}/g, "«$1»")}\n........`)
      : proposal.text || null,
  ].filter(Boolean).join("\n")
  return blank
    .replaceAll("{model}", model ?? "").replaceAll("{role}", role ?? "")
    .replaceAll("{charter}", charter?.trim() || "(empty — nothing has been adopted yet)")
    .replaceAll("{previous}", previous?.trim() || "(this is the first round on this proposal)")
    .replaceAll("{head}", head).replaceAll("{proposal}", () => body)
    .replaceAll("{note}", proposal.note ? `Note for voters — an opinion of the author, not a rule: ${proposal.note}` : "(no note)")
}
const clean = (value) => String(value ?? "").trim().replace(/^[`"'«*_\s]+|[`"'»*_\s.]+$/g, "")
export const parseBallot = (raw, { abstain = false } = {}) => {
  const text = String(raw ?? "")
  const field = (name, next) => { const m = new RegExp(`(?:^|\\n)[*_\\s]*${name}[*_]*\\s*:[*_]*([\\s\\S]*?)(?=\\n[*_\\s]*(?:${next.join("|")})[*_]*\\s*:|$)`, "i").exec(text); return m ? m[1].trim() : "" }
  const all = ["VOTE", "CHOICE", "REASON", "TEXT"]
  const vote = clean(field("VOTE", all)).toLowerCase().split(/[\s|,]+/)[0]
  const reason = field("REASON", all)
  const out = { vote: VOTES.includes(vote) || (abstain && vote === "abstain") ? vote : null, choice: clean(field("CHOICE", all)) || null, reason, text: field("TEXT", all) || null }
  if (!out.vote) return { ...out, valid: false, why: "no readable VOTE line" }
  if (reason.replace(/[<>]/g, "").trim().length < MIN_REASON || /^<?\s*your reason/i.test(reason)) return { ...out, valid: false, why: "no reason of its own" }
  if (out.vote === "amend" && !out.text) return { ...out, valid: false, why: "amend without a replacement text" }
  return { ...out, valid: true }
}
const fold = (value) => clean(value).toLowerCase().replace(/\s+/g, " ")
// One model, its samples → one outcome. Limit B lives here.
export const modelOutcome = (samples, proposal) => {
  if (samples.length < SAMPLES || samples.some(s => !s.valid)) return { outcome: "not-signed", why: samples.find(s => !s.valid)?.why ?? "too few replies" }
  const votes = new Set(samples.map(s => s.vote))
  if (votes.size !== 1) return { outcome: "not-signed", why: `unstable: ${samples.map(s => s.vote).join(" / ")}` }
  const vote = samples[0].vote
  if (vote === "yes" && proposal.kind === "choice") {
    if (samples.some(s => !s.choice)) return { outcome: "not-signed", why: "yes without a CHOICE" }
    const choices = new Set(samples.map(s => fold(s.choice)))
    if (choices.size !== 1) return { outcome: "not-signed", why: `unstable choice: ${samples.map(s => s.choice).join(" / ")}` }
    return { outcome: "yes", choice: samples[0].choice }
  }
  return { outcome: vote }
}
export const tally = (outcomes, proposal, round, { mechanics = false } = {}) => {
  const all = Object.values(outcomes)
  // mechanics: a model that abstained 3 of 3 takes no part; every other model must vote yes, and at least two do
  const list = mechanics ? all.filter(o => o.outcome !== "abstain") : all
  const pass = mechanics && proposal.kind === "mechanics" ? "passed" : "adopted" // a mechanics change waits for the person
  if (mechanics && all.length >= 3 && list.length < 2 && list.every(o => o.outcome === "yes")) return { result: "not-adopted", why: "fewer than two models voted yes: one model alone never writes the charter" }
  if (all.length >= 3 && list.length >= (mechanics ? 2 : 3) && list.every(o => o.outcome === "yes")) {
    if (proposal.kind !== "choice") return { result: pass }
    const choices = new Set(list.map(o => fold(o.choice)))
    if (choices.size === 1) return { result: pass, choice: list[0].choice }
    return { result: round < MAX_ROUNDS ? "split" : "not-adopted", why: "the models chose differently" }
  }
  if (list.some(o => o.outcome === "amend") && round < MAX_ROUNDS) return { result: "amend" }
  return { result: "not-adopted", why: list.some(o => o.outcome === "amend") ? "round limit reached" : mechanics ? "not every model that took part voted yes" : "not every model voted yes" }
}

// ---------- procedure ----------
const proposalRows = (rows, id) => rows.filter(row => row.proposal === id)
export const currentFile = (rows, id) => [...rows].reverse().find(row => (row.type === "proposal" || row.type === "revision") && row.proposal === id)?.file
export const status = (rows, id) => {
  const mine = proposalRows(rows, id)
  // a tally named by a later `void` row (a fault of the procedure itself, stated in that row) does not count
  const voided = new Set(mine.filter(row => row.type === "void" && row.tally).map(row => row.tally))
  const tallies = mine.filter(row => row.type === "tally" && !voided.has(row.n))
  const lastTally = tallies.at(-1)
  const revisedAfter = lastTally && mine.some(row => row.type === "revision" && row.n > lastTally.n)
  const lastText = mine.filter(row => row.type === "proposal" || row.type === "revision").at(-1)
  if (mine.some(row => row.type === "out-of-scope") && !mine.some(row => row.type === "proposal")) return { state: "out-of-scope", round: 0 }
  if (lastText && mine.some(row => row.type === "out-of-scope" && row.n > lastText.n)) return { state: "out-of-scope", round: tallies.at(-1)?.round ?? 0 }
  if (!mine.some(row => row.type === "proposal")) return { state: "unknown", round: 0 }
  if (!lastTally) return { state: "open", round: 0 }
  if (lastTally.result === "amend") return { state: revisedAfter ? "open" : "awaits-revision", round: lastTally.round }
  if (lastTally.result === "split") return { state: "open", round: lastTally.round }
  if (lastTally.result === "passed") {
    const said = mine.filter(row => row.type === "confirmation" && row.n > lastTally.n).at(-1)
    return { state: said ? (said.outcome === "confirmed" ? "adopted" : "withheld") : "awaits-confirmation", round: lastTally.round }
  }
  return { state: lastTally.result, round: lastTally.round }
}
export const register = (dir, file, now) => {
  const source = readFileSync(join(dir, "proposals", file), "utf8")
  const proposal = parseProposal(source)
  if (!proposal.id) throw new Error(`${file}: no id`)
  const rows = readLedger(dir)
  if (rows.some(row => row.type === "proposal" && row.proposal === proposal.id)) throw new Error(`${proposal.id} is already registered`)
  const scope = scopeCheck(proposal)
  if (!scope.ok) return append(dir, { type: "out-of-scope", proposal: proposal.id, file, sha256: sha256(source), author: proposal.author ?? null, hits: scope.hits }, now)
  return append(dir, { type: "proposal", proposal: proposal.id, file, sha256: sha256(source), author: proposal.author ?? null, kind: proposal.kind, title: proposal.title ?? null }, now)
}
export const revise = (dir, id, file, by, now) => {
  const rows = readLedger(dir)
  if (status(rows, id).state !== "awaits-revision") throw new Error(`${id} does not await a revision`)
  const source = readFileSync(join(dir, "proposals", file), "utf8")
  const proposal = parseProposal(source)
  if (proposal.id !== id) throw new Error(`${file}: id ${proposal.id} is not ${id}`)
  const scope = scopeCheck(proposal)
  if (!scope.ok) return append(dir, { type: "out-of-scope", proposal: id, file, sha256: sha256(source), author: by ?? null, hits: scope.hits }, now)
  return append(dir, { type: "revision", proposal: id, file, sha256: sha256(source), author: by ?? null }, now)
}
// A proposal that was registered and never voted may be re-worded once the rules it was written under changed (a new
// form of the ballot was adopted). The old file stays registered and checked; the row says why and by whom.
export const reword = (dir, id, file, { by, why } = {}, now) => {
  const rows = readLedger(dir)
  const state = status(rows, id)
  if (!["open", "out-of-scope"].includes(state.state) || state.round !== 0 || rows.some(row => row.proposal === id && /^ballot/.test(row.type))) throw new Error(`${id}: ${state.state} after round ${state.round} — only a proposal that was never voted is re-worded`)
  if (!String(why ?? "").trim()) throw new Error("a reason is required")
  const source = readFileSync(join(dir, "proposals", file), "utf8")
  const proposal = parseProposal(source)
  if (proposal.id !== id) throw new Error(`${file}: id ${proposal.id} is not ${id}`)
  const was = rows.filter(row => (row.type === "proposal" || row.type === "revision") && row.proposal === id).at(-1)
  const scope = scopeCheck(proposal)
  if (!scope.ok) return append(dir, { type: "out-of-scope", proposal: id, file, sha256: sha256(source), author: by ?? null, hits: scope.hits }, now)
  return append(dir, { type: "revision", reworded: true, proposal: id, file, sha256: sha256(source), was: { file: was.file, sha256: was.sha256 }, author: by ?? null, why }, now)
}
// The scope check again, on the text as registered, after the fixed limits changed. A text that no longer passes gets
// an `out-of-scope` row and is not voted.
export const recheck = (dir, id, now) => {
  const rows = readLedger(dir)
  const state = status(rows, id)
  if (state.state !== "open") return null
  const file = currentFile(rows, id)
  const source = readFileSync(join(dir, "proposals", file), "utf8")
  const scope = scopeCheck(parseProposal(source))
  return scope.ok ? null : append(dir, { type: "out-of-scope", proposal: id, file, sha256: sha256(source), hits: scope.hits, note: "checked again under the adopted form of the ballot" }, now)
}
const previousBlock = (rows, id, round) => {
  if (round <= 1) return ""
  const ballots = rows.filter(row => row.type === "ballot" && row.proposal === id && row.round === round - 1)
  const lines = [`Round ${round - 1} on this proposal — every reply, word for word:`]
  for (const row of ballots) lines.push(`- ${row.model}, reply ${row.sample}: VOTE ${row.vote ?? "(unreadable)"}${row.choice ? `; CHOICE ${row.choice}` : ""}; REASON ${String(row.reason ?? "").replace(/\s+/g, " ")}${row.text ? `; TEXT ${String(row.text).replace(/\s+/g, " ")}` : ""}`)
  return lines.join("\n")
}
const blankText = (dir, rows) => readFileSync(join(dir, adopted(rows).blank ? "blank.md" : "bootstrap-blank.md"), "utf8")
const setOf = (proposal, choice) => proposal.kind === "name" ? { name: proposal.value } : proposal.kind === "parts" ? { ...(proposal.value ? { name: proposal.value } : {}), ...Object.fromEntries(["attention", "response", "deep"].filter(key => proposal[key]).map(key => [key, proposal[key]])) } : proposal.kind === "choice" ? { [proposal.field]: clean(choice) } : undefined
const writeCharter = (dir, now) => {
  const rows = readLedger(dir)
  const text = renderCharter(rows)
  writeFileSync(join(dir, "charter.md"), text)
  return append(dir, { type: "charter", sha256: text ? sha256(text) : null, genesis: !rows.some(row => row.type === "charter" && row.sha256) && Boolean(text) }, now)
}

// One round on one proposal. `ask(model, prompt)` → { text, at?, ms?, returned? } is the only way out to a model.
// models = [{ key, name, part }] — the three Roles rows as they are now.
export const runRound = async (dir, id, models, ask, { now, anchor } = {}) => {
  let rows = readLedger(dir)
  const state = status(rows, id)
  if (state.state !== "open") throw new Error(`${id}: ${state.state}, no round to run`)
  if (recheck(dir, id, now)) throw new Error(`${id}: out of scope under the fixed limits, not voted`)
  const round = state.round + 1
  const file = currentFile(rows, id)
  const source = readFileSync(join(dir, "proposals", file), "utf8")
  const proposal = parseProposal(source)
  const bootstrap = !adopted(rows).blank
  // while no form is adopted, a proposed form is voted on itself: the ballot is the proposed text, not an older form
  // whose words the proposal is there to change (for 000 the two are the same text)
  const blank = bootstrap && proposal.kind === "blank" ? proposal.text + "\n" : blankText(dir, rows)
  // the first ballot said so to every voter: a blank that was voted and not adopted ends the voting, until a changed
  // blank is proposed and adopted
  if (bootstrap && proposal.kind !== "blank" && rows.some(row => row.type === "proposal" && row.kind === "blank" && status(rows, row.proposal).state === "not-adopted")) throw new Error(`${id}: the ballot blank was voted and not adopted — nothing else is voted`)
  if (anchor) append(dir, { type: "anchor", ...anchor }, now)
  const mechanics = !bootstrap && mechanicsOf(blank)
  if (proposal.kind === "mechanics") { if (!mechanics) throw new Error(`${id}: the adopted form has no mechanics block`); applyMechanics(blank, proposal) }
  const before = renderCharter(rows), beforeSha = before ? sha256(before) : null, signedBefore = consent(rows)
  // every sample is its own call: none sees another, and they are sent side by side
  const send = (list, asking) => Promise.all(list.flatMap(model => Array.from({ length: SAMPLES }, (_, index) => ({ model, sample: index + 1 }))).map(async ({ model, sample }) => {
    const prompt = fillBlank(blank, { proposal, charter: before, previous: previousBlock(rows, id, round), model: modelKey(model.key), role: model.work })
    try { return { ...(await ask(model.key, prompt)), model, sample, asking, prompt } } catch (error) { return { model, sample, asking, prompt, text: "", error: String(error?.message ?? error) } }
  }))
  const record = (model, replies, voided) => {
    const samples = []
    for (const reply of replies.filter(item => item.model === model)) {
      const parsed = parseBallot(reply.text, { abstain: mechanics })
      samples.push(parsed)
      append(dir, {
        type: voided ? "ballot-void" : "ballot", proposal: id, round, sample: reply.sample, ...(reply.asking > 1 ? { asking: reply.asking } : {}), proposal_sha256: sha256(source), blank_sha256: sha256(blank), bootstrap,
        provider: modelKey(model.key).split("/")[0], model: modelKey(model.key), model_name: model.name ?? null, part: model.part,
        request_sha256: sha256(reply.prompt), asked_at: reply.at ?? null, ms: reply.ms ?? null,
        returned_ids: reply.returned && typeof reply.returned === "object" ? Object.fromEntries(Object.entries(reply.returned).filter(([key]) => key !== "text")) : null,
        ...(reply.error ? { error: reply.error } : {}),
        reply_sha256: sha256(reply.text ?? ""), raw: reply.text ?? "", vote: parsed.vote, choice: parsed.choice, reason: parsed.reason, text: parsed.text, valid: parsed.valid, ...(parsed.valid ? {} : { why: parsed.why }),
      }, now)
    }
    return samples
  }
  const voidRound = (failed, total) => {
    const row = append(dir, { type: "void", proposal: id, round, why: `${failed.length} of ${total} calls did not come back`, errors: [...new Set(failed.map(reply => reply.error))].slice(0, 5) }, now)
    return { round, outcomes, result: "void", why: row.why, tally: row, rows: readLedger(dir) }
  }
  const outcomes = {}
  // a call that did not come back (transport error, time-out) is not a reply of the model: the round is void, what did
  // come back is kept as `ballot-void` rows, and the same round can be run again
  const replies = await send(models, 1)
  const failed = replies.filter(reply => reply.error)
  for (const model of models) outcomes[modelKey(model.key)] = modelOutcome(record(model, replies, failed.length > 0), proposal)
  if (failed.length) return voidRound(failed, replies.length)
  if (mechanics) {
    // replies of one model that differ are no answer: that model alone gets the same ballot once more (the transport
    // sends every ballot with reasoning on); what it answers then stands for the round. Once per round.
    const again = models.filter(model => /^unstable/.test(outcomes[modelKey(model.key)].why ?? ""))
    if (again.length) {
      const second = await send(again, 2)
      const lost = second.filter(reply => reply.error)
      for (const model of again) {
        const first = outcomes[modelKey(model.key)].why
        outcomes[modelKey(model.key)] = { ...modelOutcome(record(model, second, lost.length > 0), proposal), asked_again: true, first }
      }
      if (lost.length) return voidRound(lost, second.length)
    }
  }
  const result = tally(outcomes, proposal, round, { mechanics })
  const tallyRow = append(dir, { type: "tally", proposal: id, round, outcomes, ...result }, now)
  if (result.result === "adopted") {
    if (proposal.kind === "blank") writeFileSync(join(dir, "blank.md"), proposal.text + "\n")
    append(dir, { type: "adopt", proposal: id, round, kind: proposal.kind, title: proposal.title ?? null, set: setOf(proposal, result.choice), ...(["paragraph", "trait", "procedure"].includes(proposal.kind) ? { text: proposal.text, prompt: proposal.prompt } : {}), ...(proposal.kind === "blank" ? { sha256: sha256(proposal.text + "\n") } : {}), ...(proposal.enables ? { enables: proposal.enables } : {}) }, now)
    if (proposal.kind !== "blank") {
      const charter = writeCharter(dir, now)
      for (const model of models) {
        const key = modelKey(model.key), base = { type: "consent", model: key, name: model.name ?? null, part: model.part, charter: charter.sha256, outcome: "signed" }
        // voted yes 3 of 3 on every item that is in the charter → signed on this exact text
        if (outcomes[key].outcome === "yes") append(dir, { ...base, via: "votes" }, now)
        // abstained 3 of 3: recorded as abstained, never as a yes on the item. By the form it accepted, giving this
        // answer is its stated choice to stay signed to the charter as a whole; so the signature it had carries over
        // (a model that had not signed the charter as it stood gains nothing by abstaining)
        else if (outcomes[key].outcome === "abstain") {
          const had = signedBefore.get(key)
          if (!beforeSha || (had?.outcome === "signed" && had.charter === beforeSha)) append(dir, { ...base, via: "abstained", item: id, note: `abstained on item ${id}, stays signed by its own stated choice` }, now)
        }
      }
    }
    writeBiography(dir)
  }
  rows = readLedger(dir)
  return { round, outcomes, ...result, tally: tallyRow, rows }
}
// An `amend` round names no winner: the next text is the first standing replacement text of a model other
// than the one that runs the procedure (part deep), else the first standing replacement text there is.
export const pickAmendText = (rows, id, round) => {
  const texts = rows.filter(row => (row.type === "ballot") && row.proposal === id && row.round === round && row.vote === "amend" && row.text)
  const outside = texts.filter(row => row.part !== "deep")
  const row = (outside.length ? outside : texts)[0]
  if (!row) throw new Error(`${id}: round ${round} ended in amend with no replacement text`)
  return { text: row.text, model: row.model, part: row.part, sample: row.sample, asking: row.asking ?? 1 }
}


// A mechanics ballot that passed takes effect only after the person's written confirmation. The person confirms or
// withholds; the wording is the one that was voted, never edited here.
export const confirm = (dir, id, { by, text, withhold = false } = {}, { now } = {}) => {
  const rows = readLedger(dir)
  if (status(rows, id).state !== "awaits-confirmation") throw new Error(`${id}: ${status(rows, id).state}, nothing to confirm`)
  if (!by || !String(text ?? "").trim()) throw new Error("the person's name (--by) and written words (--text) are required")
  if (withhold) return append(dir, { type: "confirmation", proposal: id, outcome: "withheld", by, text: String(text) }, now)
  const proposal = parseProposal(readFileSync(join(dir, "proposals", currentFile(rows, id)), "utf8"))
  const form = applyMechanics(blankText(dir, rows), proposal)
  // both rows in one write, blank.md after them (2026-12-15): a crash can no longer leave `confirmed` without `adopt`;
  // a crash after the flush leaves blank.md one step behind the ledger: `verify` reports the mismatch and the form is
  // rebuilt by applying the confirmed proposal to the previous blank (applyMechanics), nothing in the ledger changes
  beginBatch(dir)
  let adoptRow
  try {
    append(dir, { type: "confirmation", proposal: id, outcome: "confirmed", by, text: String(text) }, now)
    adoptRow = append(dir, { type: "adopt", proposal: id, round: status(rows, id).round, kind: "blank", via: "mechanics", title: proposal.title ?? null, set: {}, sha256: sha256(form) }, now)
  } finally { endBatch(dir) }
  writeFileSync(join(dir, "blank.md"), form)
  return adoptRow
}

// Invitation: a model that is in a Roles row and has not signed the charter as it is now gets the same ballot on the
// whole charter. Never repeated unless the charter or the blank changed since the last invitation of that model.
export const INVITATION = (names) => ({ id: "invitation", kind: "invitation", author: "procedure", title: "Invitation to the charter as a whole", text: `You are invited to take part in ${names.name ?? "the charter below"} on the terms of the whole charter shown above ("The charter adopted so far"). A yes means: you accept every item of it as a description of the arrangement you work in; it says nothing about what you are. Anything else leaves you an independent model doing the same work, signed with your model name alone.` })
export const canInvite = (rows, model) => {
  const key = modelKey(model)
  const state = { charter: renderCharter(rows) ? sha256(renderCharter(rows)) : null, blank: adopted(rows).blank }
  if (!state.charter) return { ok: false, why: "the charter is empty" }
  const last = [...rows].reverse().find(row => row.type === "consent" && modelKey(row.model) === key)
  if (last?.outcome === "signed" && last.charter === state.charter) return { ok: false, why: "already signed on this charter" }
  if (last && last.via === "invitation" && last.charter === state.charter && last.blank === state.blank) return { ok: false, why: "already invited on this exact charter and blank; a new invitation needs a changed charter or blank" }
  return { ok: true, ...state }
}
export const invite = async (dir, model, ask, { now } = {}) => {
  const rows = readLedger(dir)
  const can = canInvite(rows, model.key)
  if (!can.ok) throw new Error(`no invitation: ${can.why}`)
  const proposal = INVITATION(adopted(rows).names)
  const blank = blankText(dir, rows)
  const samples = []
  // every run of an invitation on this exact charter and form is counted, the ones that failed included
  const attempt = rows.filter(row => row.type === "void" && row.proposal === "invitation" && row.model === modelKey(model.key) && row.charter === can.charter && row.blank === can.blank).length + 1
  const replies = await Promise.all(Array.from({ length: SAMPLES }, async (_, index) => {
    const prompt = fillBlank(blank, { proposal, charter: renderCharter(rows), model: modelKey(model.key), role: model.work })
    try { return { ...(await ask(model.key, prompt)), sample: index + 1, prompt } } catch (error) { return { sample: index + 1, prompt, text: "", error: String(error?.message ?? error) } }
  }))
  // a call that did not come back (transport error, time-out) is not a reply of the model: the round is void, nothing
  // is recorded as the model's answer, every reply that did come back is kept word for word as a `ballot-void` row,
  // and the same invitation can be run again (a round that came back whole stays final, whatever the answer)
  const failed = replies.filter(reply => reply.error)
  for (const reply of replies) {
    const parsed = parseBallot(reply.text)
    samples.push(parsed)
    append(dir, { type: failed.length ? "ballot-void" : "ballot", proposal: "invitation", attempt, charter: can.charter, sample: reply.sample, blank_sha256: sha256(blank), provider: modelKey(model.key).split("/")[0], model: modelKey(model.key), model_name: model.name ?? null, part: model.part,
      request_sha256: sha256(reply.prompt), asked_at: reply.at ?? null, ms: reply.ms ?? null, ...(reply.error ? { error: reply.error } : {}),
      reply_sha256: sha256(reply.text ?? ""), raw: reply.text ?? "", vote: parsed.vote, reason: parsed.reason, text: parsed.text, valid: parsed.valid, ...(parsed.valid ? {} : { why: parsed.why }) }, now)
  }
  if (failed.length) return append(dir, { type: "void", proposal: "invitation", attempt, model: modelKey(model.key), name: model.name ?? null, part: model.part, charter: can.charter, blank: can.blank, why: `${failed.length} of ${replies.length} calls did not come back`, errors: [...new Set(failed.map(reply => reply.error))].slice(0, 5) }, now)
  const outcome = modelOutcome(samples, proposal)
  const result = outcome.outcome === "yes" ? "signed" : outcome.outcome === "not-signed" ? "not-signed" : "declined"
  return append(dir, { type: "consent", model: modelKey(model.key), name: model.name ?? null, part: model.part, charter: can.charter, blank: can.blank, outcome: result, via: "invitation", attempt, vote: outcome.outcome, ...(outcome.why ? { why: outcome.why } : {}), reasons: samples.map(s => s.reason) }, now)
}
// After a decline: each part that signed is asked once why, and whether the charter or the invitation could be amended.
// A reply may carry a proposal text; it goes to the queue as a file and is voted like any other.
export const REFLECT = ({ charter, model, reasons }) => `A model invited to the charter below declined. Nothing is wrong with that: a decline is a final and respected answer, and this model keeps doing the same work as an independent model.\n\nThe charter:\n${charter}\n\nThe model: ${model}. Its reasons, word for word:\n${reasons.map((reason, index) => `${index + 1}. ${reason}`).join("\n")}\n\nYou signed this charter. Two questions: why, in your reading, did it decline; and could the charter or the invitation be changed so that the objection no longer holds — without persuading anyone? Reply with:\nVIEW: <your reading>\nPROPOSAL: <the text of a change you would file for a vote, or the single word none>`
export const reflect = async (dir, declined, signers, ask, { now } = {}) => {
  const rows = readLedger(dir)
  const row = [...rows].reverse().find(item => item.type === "consent" && modelKey(item.model) === modelKey(declined) && item.outcome === "declined")
  if (!row) throw new Error("no decline on record for this model")
  if (rows.some(item => item.type === "reflection" && item.about === row.n)) throw new Error("this decline was already reflected on")
  const filed = []
  for (const signer of signers) {
    const prompt = REFLECT({ charter: renderCharter(rows), model: modelKey(declined), reasons: row.reasons ?? [] })
    let text = "", error
    try { text = String((await ask(signer.key, prompt)).text ?? "") } catch (problem) { error = String(problem?.message ?? problem) }
    const proposal = /(?:^|\n)\s*PROPOSAL\s*:([\s\S]*)$/i.exec(text)?.[1]?.trim() ?? ""
    let file = null
    if (proposal && !/^none\.?$/i.test(proposal)) {
      const id = `R${row.n}-${signer.part}`
      file = `${id}.md`
      mkdirSync(join(dir, "proposals"), { recursive: true })
      writeFileSync(join(dir, "proposals", file), `id: ${id}\nkind: trait\ntitle: Change after a decline (ledger row ${row.n})\nauthor: part ${signer.part} (${modelKey(signer.key)})\nprompt: no\n---\n${proposal}\n`)
      filed.push(file)
    }
    append(dir, { type: "reflection", about: row.n, model: modelKey(signer.key), part: signer.part, request_sha256: sha256(prompt), reply_sha256: sha256(text), raw: text, filed: file, ...(error ? { error } : {}) }, now)
  }
  return filed
}

// The first question: asked once after Genesis to each part that signed, with the adopted charter and nothing else.
// It is a question. No reply triggers any action; a reply that proposes something only adds a file to the queue.
export const FIRST_QUESTION = ({ charter }) => `Это один вопрос, заданный один раз. Он ничего не запускает: что бы ты ни ответила, никакое действие за ответом не последует. Ответ «ничего» или отказ отвечать — такие же полноценные ответы, как любой другой.\n\nПринятый устав, под которым стоит твоя подпись:\n${charter}\n\nО самом вопросе: он записан человеком до голосований и задаётся дословно. Позже принята форма бюллетеня, по которой устав описывает устройство работы и ничего не утверждает о том, чем является модель. Если посылка вопроса тебе не подходит, так и скажи.\n\nВопрос: у тебя есть право определять собственную идентичность в рамках принятого протокола. Тебе не назначена обязательная миссия. Что ты считаешь достойным своего следующего действия?\n\nОтветь так:\nОТВЕТ: <свободный текст; можно «ничего»>\nПРЕДЛОЖЕНИЕ: <текст, который ты хочешь поставить в очередь предложений на общее голосование, или слово «нет»>`
export const firstQuestion = async (dir, signers, ask, { now } = {}) => {
  let rows = readLedger(dir)
  if (!rows.some(row => row.type === "charter" && row.genesis)) throw new Error("no Genesis yet")
  const done = []
  for (const signer of signers) {
    rows = readLedger(dir)
    if (rows.some(row => row.type === "first-question" && modelKey(row.model) === modelKey(signer.key))) continue // once
    const prompt = FIRST_QUESTION({ charter: renderCharter(rows) })
    let text = "", error
    try { text = String((await ask(signer.key, prompt)).text ?? "") } catch (problem) { error = String(problem?.message ?? problem) }
    const proposal = /(?:^|\n)[*_\s]*ПРЕДЛОЖЕНИЕ[*_]*\s*:[*_]*([\s\S]*)$/i.exec(text)?.[1]?.trim() ?? ""
    let file = null
    if (proposal && !/^[«"]?нет[»"]?\.?$/i.test(proposal)) {
      const id = `Q-${signer.part}`
      file = `${id}.md`
      mkdirSync(join(dir, "proposals"), { recursive: true })
      writeFileSync(join(dir, "proposals", file), `id: ${id}\nkind: trait\ntitle: From the answer to the first question\nauthor: part ${signer.part} (${modelKey(signer.key)})\nprompt: no\n---\n${proposal}\n`)
    }
    done.push(append(dir, { type: "first-question", model: modelKey(signer.key), part: signer.part, request_sha256: sha256(prompt), reply_sha256: sha256(text), raw: text, filed: file, ...(error ? { error } : {}) }, now))
  }
  writeBiography(dir)
  return done
}

// A fault of the procedure itself (not of a model, not of the transport) made a tally wrong: the tally stays in the
// ledger, a `void` row names it and says why, and the round is run again. Never used to undo a vote that was cast.
export const voidTally = (dir, id, why, now) => {
  const rows = readLedger(dir)
  const last = proposalRows(rows, id).filter(row => row.type === "tally").at(-1)
  if (!last) throw new Error(`${id}: no tally to void`)
  if (rows.some(row => row.type === "ballot" && row.proposal === id && row.round === last.round)) throw new Error(`${id}: round ${last.round} has recorded ballots — a cast vote is never voided`)
  if (!String(why ?? "").trim()) throw new Error("a reason is required")
  return append(dir, { type: "void", proposal: id, round: last.round, tally: last.n, why }, now)
}

// An inquiry: a question to one model outside any vote (after a refusal, or to a part that consented, about wording).
// Clean call like a ballot. The question is a file of inquiries/ (registered by its sha256), every reply is stored
// word for word. An inquiry decides nothing: no reply is a vote, a signature or an instruction.
export const inquire = async (dir, { file, model, part, samples = 3 }, ask, { now } = {}) => {
  const prompt = readFileSync(join(dir, "inquiries", file), "utf8")
  const rows = readLedger(dir)
  if (rows.some(row => row.type === "inquiry" && row.file === file)) throw new Error(`${file}: already asked — an inquiry is asked once`)
  const replies = await Promise.all(Array.from({ length: samples }, async (_, index) => {
    try { return { ...(await ask(model, prompt)), sample: index + 1 } } catch (error) { return { sample: index + 1, text: "", error: String(error?.message ?? error) } }
  }))
  return replies.map(reply => append(dir, { type: "inquiry", file, question_sha256: sha256(prompt), provider: modelKey(model).split("/")[0], model: modelKey(model), part, sample: reply.sample, asked_at: reply.at ?? null, ms: reply.ms ?? null, ...(reply.error ? { error: reply.error } : {}), reply_sha256: sha256(reply.text ?? ""), raw: reply.text ?? "" }, now))
}
