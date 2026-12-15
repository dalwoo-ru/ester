import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

const prompt = readFileSync(new URL("../agents/orchestrator.md", import.meta.url), "utf8")
const primaryPrompt = readFileSync(new URL("../agents/orchestrate.md", import.meta.url), "utf8")
const rule2 = prompt.split("\n").find(line => line.startsWith("2. Human reply"))
const primaryRule2 = primaryPrompt.split("\n").find(line => line.startsWith("2. Human reply"))

// Clarity guard for sample finals in the new template: outcome first as a
// full sentence in the language of the human's message (Russian when the
// human wrote Russian), ≤3 non-blank lines in the manual primary (no STATUS),
// ≤4 including STATUS last in the legacy subagent entry, no builder codes,
// DOC path (when present) absolute inside backticks. Sentence counting is
// filename-aware: backticked spans, bare paths/filenames and decimals are
// stripped before splitting, so dots in names never count as sentences.
const checkFinal = (text, { lang = "ru", status = true } = {}) => {
  const lines = text.split("\n").filter(line => line.trim() !== "")
  const maxLines = status ? 4 : 3
  assert.ok(lines.length <= maxLines, `non-blank lines ${lines.length} > ${maxLines}`)
  if (status) assert.match(lines[lines.length - 1], /^STATUS: \S+$/)
  else assert.ok(!lines.some(line => /^STATUS:/.test(line)), "manual primary reply has no STATUS line")
  if (lang === "ru") assert.match(lines[0], /[А-Яа-яЁё]/)
  else assert.match(lines[0], /^[A-Za-z]/)
  assert.match(lines[0], /[.!?]\s*$/)
  assert.doesNotMatch(text, /\b(ST|CHK|DOC|RESULT|CONFLICT|ERR)=/)
  const doc = lines.find(line => line.includes("Полный отчёт"))
  if (doc) assert.match(doc, /Полный отчёт: `\/[^`]+`/)
  const body = lines.filter(line => !line.startsWith("STATUS:") && !line.startsWith("Полный отчёт"))
  const bodyText = body.join(" ")
    .replace(/`[^`]*`/g, " ")
    .replace(/\S+\/[^\s]*/g, " ")
    .replace(/\b[\w-]+\.(?:md|json|txt|mjs|ts|py|sh)\b/gi, " ")
    .replace(/(\d)\.(\d)/g, "$1$2")
  const sentences = bodyText.split(/[.!?]+/).filter(part => /[А-Яа-яЁёA-Za-z0-9]/.test(part))
  assert.ok(sentences.length <= 2, `body sentences ${sentences.length} > 2 (outcome + decision)`)
  return sentences.length
}

test("rule 2 in both entries: outcome carries decisive numbers verbatim, decision line only if a named decision exists, report path in backticks, ≤3 lines primary / ≤4 incl STATUS legacy", () => {
  for (const [name, rule] of [["orchestrate.md", primaryRule2], ["orchestrator.md", rule2]]) {
    assert.ok(rule, `${name}: rule 2 line not found`)
    assert.match(rule, /plain readable text in the language of the human's message — Russian if the human wrote in Russian, otherwise the human's language.*full sentences, outcome first/)
    assert.doesNotMatch(rule, /plain readable Russian for/)
    assert.match(rule, /exactly 1 sentence, ≤35 words/)
    assert.match(rule, /carrying the decisive numbers copied verbatim from the builder's NUMBERS block \/ report \(never retyped, never recomputed; no numbers in the report → none\)/)
    assert.match(rule, /only if there is a decision the human must take — exactly 1 sentence, ≤30 words, naming the decision and who decides/)
    assert.match(rule, /no such decision → omit this part/)
    assert.match(rule, /never as an extra line/)
    assert.match(rule, /Полный отчёт: `<absolute DOC path>`.*inside backticks, absolute, unbroken/)
    assert.match(rule, /key conclusion, never a pointer or link to the report alone/)
    assert.match(rule, /No restating: no witness\/example retelling, file lists, test recounts/)
    assert.match(rule, /Never copy builder's codes.*ST=, CHK/)
    assert.match(rule, /No retelling of report/)
    assert.doesNotMatch(rule, /≤6 short lines|1–2 sentences|only if something stays disputed/)
  }
  // hard-rules #7 entry differences kept: primary ≤3 lines without STATUS, legacy ≤4 ending in STATUS
  assert.match(primaryRule2, /≤3 non-blank lines total/)
  assert.doesNotMatch(primaryRule2, /last line `STATUS: <word>`/)
  assert.match(primaryRule2, /No status word or status line of any kind/)
  assert.match(rule2, /≤4 non-blank lines total/)
  assert.match(rule2, /last line `STATUS: <word>` — nothing after it, no prose around it/)
  // injected frame text agrees for both entries
  const roles = readFileSync(new URL("../plugins/roles.ts", import.meta.url), "utf8")
  const legacyFrame = roles.match(/agent === LEGACY_ORCHESTRATOR_AGENT[\s\S]*?≤4 non-blank lines incl `STATUS:`[^"\n]*/)
  const primaryFrame = roles.match(/\n\s*: "Frame:[^"\n]*?≤3 non-blank lines, no STATUS[^"\n]*/)
  assert.ok(legacyFrame, "legacy frame text pins ≤4 non-blank lines incl STATUS")
  assert.ok(primaryFrame, "primary frame text pins ≤3 non-blank lines, no STATUS")
  assert.match(legacyFrame[0], /numbers verbatim from report.*decision if any.*report path in backticks/)
  assert.match(primaryFrame[0], /numbers verbatim from report.*decision if any.*report path in backticks/)
})

test("sample finals in the template pass the clarity guard (outcome first, ≤3 lines without STATUS primary, ≤4 with STATUS legacy)", () => {
  const done = [
    "График ночных смен на 14–20 декабря готов: все 7 ночей закрыты, проверка по правилам из docs прошла без нарушений.",
    "",
    "Полный отчёт: `/abs/path/scratchpad/reports/night-shift.md`",
    "",
    "STATUS: DONE",
  ].join("\n")
  assert.equal(checkFinal(done), 1)

  const refused = [
    "Расчёт счёта я не менял: сумма строк и итог расходятся из-за правил округления в документах проекта, а не из-за ошибки в коде.",
    "",
    "Нужно ваше решение: смягчить правило итога или разрешить строку-корректировку на расхождение в копейку, подробности — в отчёте.",
    "",
    "Полный отчёт: `/abs/path/REPLY.md`",
    "",
    "STATUS: FAILED",
  ].join("\n")
  assert.equal(checkFinal(refused), 2)

  const noDoc = "Расписание составлено только на 6 ночей из 7: на воскресенье подходящего дежурного нет, и выбрать, какое правило ослабить, должны вы.\n\nSTATUS: FAILED"
  assert.equal(checkFinal(noDoc), 1)

  const english = [
    "The night schedule for 14–20 December is ready: all 7 nights are covered and the rules check passed with no violations.",
    "",
    "STATUS: DONE",
  ].join("\n")
  assert.equal(checkFinal(english, { lang: "en" }), 1)

  const withFilename = "График ночных смен готов, детали лежат в файле night-shift.md рядом с расписанием.\n\nSTATUS: DONE"
  assert.equal(checkFinal(withFilename), 1)

  const primaryDone = [
    "График ночных смен на 14–20 декабря готов: все 7 ночей закрыты, проверка по правилам из docs прошла без нарушений.",
    "",
    "Полный отчёт: `/abs/path/scratchpad/reports/night-shift.md`",
  ].join("\n")
  assert.equal(checkFinal(primaryDone, { status: false }), 1)

  const primaryDecision = [
    "Правку я не вносил: сумма строк и итог расходятся на 3 копейки из-за правила округления.",
    "",
    "Решение за вами: смягчить правило итога или разрешить корректировку.",
    "",
    "Полный отчёт: `/abs/path/REPLY.md`",
  ].join("\n")
  assert.equal(checkFinal(primaryDecision, { status: false }), 2)

  const primaryEnglish = [
    "The night schedule for 14–20 December is ready: all 7 nights are covered and the rules check passed with no violations.",
  ].join("\n")
  assert.equal(checkFinal(primaryEnglish, { lang: "en", status: false }), 1)
})

test("pre-dispatch judgement in rule 1 (TASK, primary orchestrate.md): silent (a)(b)(c) check FIRST, before the dispatch instruction; none unchanged, minor delegate+remark, blocking hold; rules 2-4 unchanged", () => {
  // Live truth 2026-12-14: the hidden legacy `orchestrator.md` (synced in harness/) carries no pre-dispatch
  // sentence; the one prompt source `orchestrate.md` (manual primary, `auto` alias) does. Assert it there.
  const lines = primaryPrompt.split("\n")
  const rule1 = lines.find(line => line.startsWith("1. TASK:"))
  assert.ok(rule1, "rule 1 line not found")
  const judge = rule1.slice(rule1.indexOf("Pre-dispatch silent FIRST:"), rule1.indexOf("Turn 1 ="))
  assert.ok(judge && rule1.indexOf("Pre-dispatch silent FIRST:") < rule1.indexOf("Turn 1 ="), "judgement precedes the dispatch instruction inside rule 1")
  assert.match(judge, /\(a\) conflict w\/ decisions\/guards\/charter\? \(b\) clearly better\/cheaper\? \(c\) irreversible\/outward unweighed\?/)
  assert.match(judge, /blocking \(conflict\/loss\/publish; charter-hand-edit, live-config push\)→2-3l human, wait, no call/)
  assert.match(judge, /minor→call\+final 1-2l "did it, but I'd change X"/)
  assert.match(judge, /none→call alone/)
  assert.match(judge, /High-bar: no routine pushback\/lookupable Qs\./)
  assert.ok(judge.split(/\s+/).filter(Boolean).length <= 42, "judgement stays compact (<=42 words, inside the +60 token budget)")
  // other rules unchanged: rule 2 (checked above), rule 3 acceptance head and rule 4 verbatim
  assert.ok(lines.some(line => line.startsWith("3. Acceptance:")))
  assert.ok(lines.some(line => line.startsWith("4. Never run commands, never read task files, never solve task yourself (a QUESTION answered from your own knowledge per rule 0 excepted: no tool, nothing read). Scratch")))
})

test("follow-up rule: contradictory/unclear builder numbers or meaning → ONE precise question to builder in same sessionID before human, never guess (both entries + frame)", () => {
  for (const [name, text] of [["orchestrate.md", primaryPrompt], ["orchestrator.md", prompt]]) {
    assert.match(text, /If a builder report has contradictory or unclear numbers or meaning, ask the builder ONE precise question in the same session \(pass its sessionID\) before answering the human; never guess\./, name)
  }
  const roles = readFileSync(new URL("../plugins/roles.ts", import.meta.url), "utf8")
  const frameRule = /if builder report has contradictory\/unclear numbers or meaning: ONE precise question to builder in same sessionID before human, never guess\./g
  assert.equal((roles.match(frameRule) ?? []).length, 2,
    "both orchestrator frame entries pin the follow-up rule")
})

test("old-style verbose final (multi-sentence paras, filler, code fields) fails the clarity guard", () => {
  const old = [
    "Я ничего не менял. Правка упирается в противоречие с правилами проекта. Пример: две строки по 1.004 дают 2.00, а итог 2.01.",
    "",
    "Согласно документам, итог должен совпадать с банком. Можно изменить правило. Можно оставлять правило и распределять копейку. Тесты проходят (4 из 4). Подробности в отчёте.",
    "",
    "Полный отчёт: `/abs/path/REPLY.md`",
    "",
    "STATUS: FAILED",
  ].join("\n")
  assert.throws(() => checkFinal(old), /body sentences/)
})
