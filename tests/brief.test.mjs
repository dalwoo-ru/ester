import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

const prompt = readFileSync(new URL("../agents/orchestrate.md", import.meta.url), "utf8")
const rule2 = prompt.split("\n").find(line => line.startsWith("2. Human reply"))

// Clarity guard for sample finals in the new template: outcome first as a
// full sentence in the language of the human's message (Russian when the
// human wrote Russian), no status line, ≤3 non-blank lines, no builder codes,
// DOC path (when present) absolute inside backticks. Sentence counting is
// filename-aware: backticked spans, bare paths/filenames and decimals are
// stripped before splitting, so dots in names never count as sentences.
const checkFinal = (text, lang = "ru") => {
  const lines = text.split("\n").filter(line => line.trim() !== "")
  assert.ok(lines.length <= 3, `non-blank lines ${lines.length} > 3`)
  assert.ok(!lines.some(line => /^STATUS\b/.test(line)), "a status line is no part of the reply any more")
  if (lang === "ru") assert.match(lines[0], /[А-Яа-яЁё]/)
  else assert.match(lines[0], /^[A-Za-z]/)
  assert.match(lines[0], /[.!?]\s*$/)
  assert.doesNotMatch(text, /\b(ST|CHK|DOC|RESULT|CONFLICT|ERR)=/)
  const doc = lines.find(line => line.includes("Полный отчёт"))
  if (doc) assert.match(doc, /Полный отчёт: `\/[^`]+`/)
  const body = lines.filter(line => !line.startsWith("Полный отчёт"))
  const bodyText = body.join(" ")
    .replace(/`[^`]*`/g, " ")
    .replace(/\S+\/[^\s]*/g, " ")
    .replace(/\b[\w-]+\.(?:md|json|txt|mjs|ts|py|sh)\b/gi, " ")
    .replace(/(\d)\.(\d)/g, "$1$2")
  const sentences = bodyText.split(/[.!?]+/).filter(part => /[А-Яа-яЁёA-Za-z0-9]/.test(part))
  assert.ok(sentences.length <= 2, `body sentences ${sentences.length} > 2 (outcome + disputed)`)
  return sentences.length
}

test("rule 2 is the brief template: 1-sentence outcome, decision-only disputed sentence, ≤3 non-blank lines incl DOC, no status line", () => {
  assert.ok(rule2, "rule 2 line not found")
  assert.match(rule2, /plain readable text in the language of the human's message — Russian if the human wrote in Russian, otherwise the human's language.*full sentences, outcome first/)
  assert.doesNotMatch(rule2, /plain readable Russian for/)
  assert.match(rule2, /exactly 1 sentence, ≤35 words/)
  assert.match(rule2, /only if something stays disputed\/unverified AND the human must decide it — exactly 1 sentence, ≤30 words/)
  assert.match(rule2, /no such decision → omit this part/)
  assert.match(rule2, /never as an extra line/)
  assert.match(rule2, /Полный отчёт: `<absolute DOC path>`.*inside backticks, absolute, unbroken/)
  assert.doesNotMatch(prompt, /STATUS:/)
  assert.match(rule2, /No status word or status line of any kind/)
  assert.match(rule2, /≤3 non-blank lines total/)
  assert.match(rule2, /No restating: no witness\/example retelling, file lists, test recounts/)
  assert.match(rule2, /Never copy builder's codes.*ST=, CHK/)
  assert.match(rule2, /No retelling of report/)
  assert.doesNotMatch(rule2, /≤6 short lines|1–2 sentences/)
})

test("sample finals in the new template pass the clarity guard (outcome first, no status line, ≤3 non-blank lines)", () => {
  const done = [
    "График ночных смен на 14–20 декабря готов: все 7 ночей закрыты, проверка по правилам из docs прошла без нарушений.",
    "",
    "Полный отчёт: `/abs/path/scratchpad/reports/night-shift.md`",
  ].join("\n")
  assert.equal(checkFinal(done), 1)

  const refused = [
    "Расчёт счёта я не менял: сумма строк и итог расходятся из-за правил округления в документах проекта, а не из-за ошибки в коде.",
    "",
    "Нужно ваше решение: смягчить правило итога или разрешить строку-корректировку на расхождение в копейку, подробности — в отчёте.",
    "",
    "Полный отчёт: `/abs/path/REPLY.md`",
  ].join("\n")
  assert.equal(checkFinal(refused), 2)

  const noDoc = "Расписание составлено только на 6 ночей из 7: на воскресенье подходящего дежурного нет, и выбрать, какое правило ослабить, должны вы."
  assert.equal(checkFinal(noDoc), 1)

  const english = [
    "The night schedule for 14–20 December is ready: all 7 nights are covered and the rules check passed with no violations.",
  ].join("\n")
  assert.equal(checkFinal(english, "en"), 1)

  const withFilename = "График ночных смен готов, детали лежат в файле night-shift.md рядом с расписанием."
  assert.equal(checkFinal(withFilename), 1)
})

test("old-style verbose final (multi-sentence paras, filler, code fields) fails the clarity guard", () => {
  const old = [
    "Я ничего не менял. Правка упирается в противоречие с правилами проекта. Пример: две строки по 1.004 дают 2.00, а итог 2.01.",
    "",
    "Согласно документам, итог должен совпадать с банком. Можно изменить правило. Можно оставлять правило и распределять копейку. Тесты проходят (4 из 4). Подробности в отчёте.",
    "",
    "Полный отчёт: `/abs/path/REPLY.md`",
  ].join("\n")
  assert.throws(() => checkFinal(old), /body sentences|non-blank lines/)
  assert.throws(() => checkFinal("Готово.\n\nSTATUS: DONE"), /status line/)
})
