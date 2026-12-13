// Gatekeeper core (c25): pure decision logic, no OpenCode imports — importable by `node --test` and the replay CLI.
// Routes (binary): weak-direct (light + medium, the `explore` model, no tools) · harness (= strong: the orchestrator, default,
// and every doubt). Asymmetry is deliberate: light→harness costs time only, heavy→weak costs quality.
import { createHash } from "node:crypto"

// Route values as written to labels and ledgers: `direct` (the quick answer) and `deep` (the long work). Until
// 2026-12-13 they were written `weak-direct` and `harness`: stored labels and old ledger rows are mapped on read
// (`normRoute`), never rewritten. The constant names WEAK / HARNESS are code identifiers and stay.
export const RESPONSE = "direct"
export const HARNESS = "deep"
const ROUTE_OLD = { "weak-direct": RESPONSE, harness: HARNESS }
export const normRoute = (route) => ROUTE_OLD[route] ?? route
// Role values in ledgers = part ids: attention (the classifier), response (the quick answer), deep (the long work).
// Before: `explore` / `orchestrator` / `weak` (those stay the ids of the Settings → Roles rows, which are not renamed).
const ROLE_OLD = { explore: "response", weak: "response", orchestrator: "deep", classifier: "attention", gatekeeper: "attention" }
export const normRole = (role) => ROLE_OLD[role] ?? role
export const normRow = (row) => row && typeof row === "object" ? { ...row, ...(row.route !== undefined ? { route: normRoute(row.route) } : {}), ...(row.decided !== undefined ? { decided: normRoute(row.decided) } : {}), ...(row.role !== undefined ? { role: normRole(row.role) } : {}) } : row
// stored labels of a request, old values mapped in place (the request copy only; nothing stored is rewritten)
export const normLabels = (messages) => { for (const message of messages ?? []) { const gate = message?.metadata?.gate; if (gate && ROUTE_OLD[gate.route]) gate.route = ROUTE_OLD[gate.route] } return messages }
// the classifier reads `prev_route=` in its prompt: the values it was measured with are kept there byte for byte
const ROUTE_WIRE = { [RESPONSE]: "weak-direct", [HARNESS]: "harness" }
export const PASS = "pass" // gate not applicable to this session (non-root, manual agent pick): nothing touched

export const DEFAULTS = Object.freeze({
  tauWeak: 0.8,
  softTau: 0.9,           // confidence at which the classifier's "read-only question" beats a soft work-word hit
  timeoutWeakChars: 120,  // classifier timeout: messages up to this length with no act hit go weak
  weakSteps: 10, // GATE_WEAK_READ: requests of one weak turn that may carry tools; the next one has none and the turn is escalated
  timeoutMs: 2000,
  maxChars: 6000,
  digestChars: 400,       // a longer message reaches the classifier as its first `digestHead` + last `digestTail` characters
  digestHead: 250,
  digestTail: 150,
  resubscribeMs: 1000,    // event stream lost: first retry after this long, doubled each time up to `resubscribeMaxMs`
  resubscribeMaxMs: 30000,
  lruSize: 512,
  // Classifier chain (human decision 2026-12-11, bench: scratchpad/reports/c25-classifier-bench.md): primary = DeepSeek
  // v4.1 flash-fast with reasoning off (the `off` variant is a config entry, see CHANGES.md), fallback = free iceman,
  // then harness. Both share ONE 2 s budget; the fallback is asked only when the primary errors or is on pause —
  // never after a timeout or an unparseable answer. GATE_MODELS overrides the list.
  models: ["commandcode/deepseek/deepseek-v4.1-flash-fast#off", "opencode-go/iceman-contributor-free"],
  cooldownMs: 60000,
  homeAgent: "auto",
  // Settings → Roles rows (config `agents`, mode subagent): model holders the gate reads on every message, no restart
  manualAgent: "orchestrate", // the manual primary: its file is the ONE prompt source, `auto` is an alias of it (see AUTO_AGENT_RULE)
  roleHome: "orchestrator", // strong route: the orchestrator model behind `auto`
  roleClassifier: "gatekeeper",     // classifier model (head of the chain; DEFAULTS.models stay as the fallback)
  roleWeak: "explore",              // weak route: its model only (no codebase-search prompt, no tools)
  // weak model when the `explore` row has none (GATE_WEAK_MODELS = explicit ordered list, first unpaused wins)
  weakModels: ["claude-agent/haiku"],
  // Strong context cap: when the last answer's request was this many tokens, ONE compaction is requested (step
  // compaction: one cache miss per compaction, not a sliding trim that would miss on every turn). 0 = off.
  ctxCap: 250000,
  // a weak turn needs the whole history to fit the weak model's window: above this share of it → strong
  weakWindowShare: 0.85,
  hintHi: 0.9, // classifier confidence shown to the orchestrator as `conf=hi`
  carryChars: 4000, // text of an unanswered weak message carried into the strong message that overtook it
})

export const modeOf = (value) => value === "off" || value === "enforce" || value === "shadow" ? value : "shadow"

// ---------- features ----------
const WATCHDOG = /^\s*Loop watchdog:/i
// a builder report delivered as a message of its own (the host wraps it): always the orchestrator's
const BACKGROUND = /^\s*<background-result\b/i
const LOOP_WORD = /(?:^|[^\p{L}\p{N}_])(?:loop|луп\p{L}*|watchdog)(?![\p{L}\p{N}_])|цикл\p{L}*\s+улучшени|improve\b.{0,60}\buntil\b|keep iterating|улучшай\p{L}*.{0,60}пока/iu
const SLASH = /^\s*\/[a-z][\w-]*/i
const MENTION = /(?:^|\s)@[\w./-]+/
const URL = /https?:\/\/\S+/i
const PATHISH = /(?:^|[\s`'"(])(?:~|\.{1,2})?\/?[\w.-]+\/[\w./-]+|(?:^|[\s`'"(])[\w-]+\.(?:py|ts|tsx|js|jsx|mjs|cjs|json|jsonl|md|sh|ya?ml|toml|csv|txt|log|sql|go|rs|java|kt|c|h|cpp|html|css|lock|env)(?![\p{L}\p{N}])/iu
const CODE_BLOCK = /```/
// Work verbs: imperative "do something to the project / the world". RU stems + EN words.
const WORK_RU = /(?:^|[^\p{L}])(?:исправ|почин|поправ|пофикс|запуст|запуск|прогон|провер|найди|поищи|погугл|посмотри|глянь|открой|прочитай|прочти|измени|поменя|замени|добав|удали|убери|создай|закоммит|коммитн|запуш|задепло|разверн|установ|обнови|отрефактор|рефактор|реализу|имплемент|сделай|доделай|переделай|собери|замер|измер|протестир|почист|переимен|перенеси|скопируй|вынеси|внедри|подключи|настрой|залей|смёрдж|смердж|откати|накати|продолж)\p{L}*/iu
const WORK_EN = /\b(?:fix|run|rerun|edit|commit|push|deploy|install|implement|refactor|build|create|delete|remove|rename|update|check|test|debug|grep|open|search|measure|benchmark|merge|revert|rollback|migrate|scaffold|lint|compile|patch|continue|proceed)\b/i
// GATE_WEAK_READ: the weak turn may READ project files. Verbs that only look ("найди", "прочитай", "open") no longer
// force strong; every verb that changes, creates or runs something still does (`act`). Nothing else is a veto: words
// about state, the web or earlier turns are the classifier's call (`rw`), and the weak model hands over when it cannot answer.
const ACT_RU = new RegExp(WORK_RU.source.replace("найди|поищи|", "").replace("посмотри|глянь|открой|прочитай|прочти|", "запиш|впиш|допиш|перепиш|сохран|вставь|"), "iu")
const ACT_EN = new RegExp(WORK_EN.source.replace("grep|open|search|", ""), "i")
// An English work word is often a noun ("the function or test that calls it", "the build script"): a HARD hit is the
// verb in an order position only — first word of the message or of a sentence, or after please / can you / and / then.
// Anywhere else it is a SOFT hit: strong unless the classifier is sure it is a read-only question. Russian stems are
// imperative forms already → always hard.
const ACT_EN_ORDER = new RegExp(String.raw`(?:^|[.!?;:\n]\s*|\b(?:please|pls|and|then|also|now|just|can you|could you|would you|will you|let's|lets|go)[\s,]+)(?:${WORK_EN.source.replace("grep|open|search|", "").replace(/^\\b\(\?:|\)\\b$/g, "")}|add|write|change|modify|replace|append|insert|save|move|copy|make|apply|set up|clean up)\b`, "i")
// A whole message that is only a greeting, thanks or goodbye (any time), or a bare acknowledgement: no classifier call.
const TRIVIAL_ALWAYS = String.raw`(?:привет(?:ик|ствую)?|здравствуй(?:те)?|здрасьте|добр(?:ый|ое|ой) (?:день|утро|вечер|ночи)|хай|хелло|спасибо(?: большое| огромное)?|благодарю|спс|пасиб(?:о|а)?|пока|до свидания|до встречи|hi|hello|hey|yo|good (?:morning|afternoon|evening|night)|thanks(?: a lot)?|thank you(?: very much| so much)?|thx|ty|bye|goodbye|see you)`
const TRIVIAL_ACK = String.raw`(?:ок|окей|понял|поняла|понятно|ясно|хорошо|отлично|супер|круто|класс|ok|okay|got it|i see|nice|great|cool)`
const trivialOf = words => new RegExp(String.raw`^\s*${words}(?:[\s,.!]+${words})*[\s.!)]*$`, "iu")
const TRIVIAL = trivialOf(TRIVIAL_ALWAYS), TRIVIAL_ANY = trivialOf(String.raw`(?:${TRIVIAL_ALWAYS}|${TRIVIAL_ACK})`)
export const RESPONSE_TOOLS = Object.freeze(["read", "grep", "glob", "list"])
// Words that point at project / machine / session state — the answer lives outside the message.
const PROJECT_RU = /(?:^|[^\p{L}])(?:репо\p{L}*|проект\p{L}*|файл\p{L}*|папк\p{L}*|директори\p{L}*|каталог\p{L}*|ветк\p{L}*|коммит\p{L}*|тест(?:ы|ов|ах|ами|у|е|а)?|лог(?:и|ов|ах|е|а)?|билд\p{L}*|сборк\p{L}*|харнес\p{L}*|плагин\p{L}*|конфиг\p{L}*|диф\p{L}*|бенч\p{L}*|скрипт\p{L}*|бэклог\p{L}*|билдер\p{L}*|субагент\p{L}*|оркестратор\p{L}*|кодов\p{L}+ баз\p{L}*|отчёт\p{L}*|отчет\p{L}*)(?![\p{L}])/iu
const PROJECT_EN = /\b(?:repo|repository|project|files?|folder|directory|branch|commits?|tests?|logs?|build|harness|plugins?|config|codebase|diff|bench|scripts?|backlog|builder|subagent|orchestrator|pull request|PR|cycle file|report)\b/i
const CONFIRM_WORD = String.raw`(?:да|нет|не надо|ок|окей|ага|угу|давай|го|делай|продолжай|дальше|ещё|еще|верно|согласен|подтверждаю|\+|yes|yep|no|ok|okay|sure|go|go on|go ahead|do it|continue|proceed|next|more|right|agreed|y|n)`
const CONFIRM = new RegExp(String.raw`^\s*${CONFIRM_WORD}(?:[\s,.!]+${CONFIRM_WORD})*\s*[.!]*\s*$`, "i")
const ANAPHORA = /(?:^|[^\p{L}])(?:это|этот|эта|эти|этого|этим|там|тут|его|её|их|тогда|а если|а почему|а как|второй|первый|третий|вариант\p{L}*|пункт\p{L}*)(?![\p{L}])|\b(?:it|that|this|those|these|there|then|what about|and why|the (?:first|second|third|last) one|option|point)\b/iu
const NEGATIVE = /(?:^|[^\p{L}])(?:неправильно|неверно|не то|не так|ошиб\p{L}*|чушь|бред|ерунда|ты не понял|не понял\p{L}*|плохо|ещё раз|еще раз|повтори|заново|переделай)(?![\p{L}])|\b(?:wrong|incorrect|not what|nonsense|you misunderstood|try again|redo|bad answer)\b/iu

export const features = (text, { files = [], agents = [], skills = [], prev, messageID } = {}) => {
  const raw = typeof text === "string" ? text : ""
  const t = raw.trim()
  const len = t.length
  const questions = (t.match(/\?/g) ?? []).length
  const prevRoute = normRoute(prev?.route)
  const short = len <= 60
  return {
    len,
    lang: /[а-яё]/i.test(t) ? "ru" : "en",
    empty: len === 0,
    attach: Array.isArray(files) && files.length > 0,
    watchdog: WATCHDOG.test(raw) || (typeof messageID === "string" && messageID.startsWith("msg_watchdog_")),
    background: BACKGROUND.test(raw),
    loopWord: LOOP_WORD.test(t), // used ONLY when the classifier gave no verdict in time (see `decide`); never a rule
    mention: (Array.isArray(agents) && agents.length > 0) || (Array.isArray(skills) && skills.length > 0) || MENTION.test(t) || SLASH.test(t),
    url: URL.test(t),
    path: PATHISH.test(t),
    code: CODE_BLOCK.test(t),
    work: WORK_RU.test(t) || WORK_EN.test(t),
    act: ACT_RU.test(t) || ACT_EN.test(t),
    actHard: ACT_RU.test(t) || ACT_EN_ORDER.test(t),
    // greeting / thanks / goodbye; a bare "ок" / "понял" only when it does not answer a strong turn
    trivial: len <= 60 && !(Array.isArray(files) && files.length > 0) && (TRIVIAL.test(t) || (TRIVIAL_ANY.test(t) && (!prevRoute || prevRoute === RESPONSE))),
    project: PROJECT_RU.test(t) || PROJECT_EN.test(t),
    questions,
    confirm: CONFIRM.test(t),
    // short reply that leans on the previous non-weak turn: belongs to whoever answered that turn
    followup: Boolean(prevRoute && prevRoute !== RESPONSE && prevRoute !== PASS && short && (CONFIRM.test(t) || ANAPHORA.test(t))),
    negFollow: prevRoute === RESPONSE && len <= 200 && NEGATIVE.test(t),
    prevRoute: prevRoute ?? null,
  }
}

// ---------- hard rules (no model): every one of them means "harness", decided in ~0 ms ----------
// env: { override, busy, maxChars }
export const hardRule = (f, env = {}) => {
  if (env.override) return "override"
  if (f.watchdog) return "loop-watchdog"
  if (f.background) return "background-result"
  if (env.busy) return "busy"
  if (f.empty) return "empty"
  if (f.mention) return "mention"
  if (f.len > (env.maxChars ?? DEFAULTS.maxChars)) return "too-long"
  if (f.negFollow) return "negative-followup"
  if (f.confirm && f.prevRoute && f.prevRoute !== RESPONSE) return "confirm-followup"
}

// Session-level applicability. PASS = the human owns this session's agent (or it is a child session): gate stays out.
export const applicable = ({ root, agent, homeAgent = DEFAULTS.homeAgent }) => {
  if (!root) return "non-root"
  if (agent !== homeAgent) return "manual-agent"
}

// ---------- heuristic veto ----------
// The ONE thing the rules decide against the classifier: a work order. weakRead (GATE_WEAK_READ=1, the weak turn reads
// files): a work verb in an order position (`rw` = 1) or, softer, a work word anywhere (`soft`: strong unless the
// classifier is sure it is a read-only question). A link also means strong (the weak turn has no web). Without weakRead
// the weak turn has no tools at all, so a path, a project word or any work word also means strong. No difficulty score: difficulty is the classifier's label.
export const heuristic = (f, { weakRead: responseRead = false } = {}) => {
  const rwWhy = (responseRead ? ["url", "actHard"] : ["path", "url", "work", "project"]).filter(key => f[key]).map(key => key === "actHard" ? "act" : key)
  const soft = Boolean(responseRead && f.act && !f.actHard) // a work word that is not in an order position
  return { rw: rwWhy.length ? 1 : 0, rwWhy, ...(soft ? { soft } : {}) }
}

// ---------- classifier verdict ----------
// Exactly one line `k=<q|t|p|u|c> d=<e|h> rw=<0|1> c=<0..1>` (`k` may be missing: verdicts captured before the category).
// Anything else → null → strong. `l` / `m` (the labels of the 3-route gate) are read as `e`.
export const parseVerdict = (text) => {
  if (typeof text !== "string") return null
  const match = /^\s*(?:k=([qtpuc])\s+)?d=([elmh])\s+rw=([01r])\s+c=(0(?:\.\d+)?|1(?:\.0+)?)\s*$/.exec(text)
  if (!match) return null
  return { ...(match[1] ? { k: match[1] } : {}), d: match[2] === "h" ? "h" : "e", rw: match[3] === "r" ? "r" : Number(match[3]), c: Number(match[4]) }
}
// The human's category set (2026-12-12), the same four the orchestrator's own triage uses (rule 0 of its prompt):
// question → answer; task → hand to executor; proposal → answer + propose a task, nothing executed until the human
// agrees; unclear → ask. Mixed message = the highest-need one (task > proposal > question).
// c = control: the message runs, steers or inspects the improvement loop or the harness itself → always the orchestrator
export const CATEGORY = Object.freeze({ q: "question", t: "task", p: "proposal", u: "unclear", c: "control" })

// Two classes (human decision 2026-12-12): `e` = a small model answers it from the chat alone (light AND medium
// questions), `h` = very hard. The 3-label version made the model flap l/m on the same text ("почему небо синее":
// 3× l, 2× m) and every m was a strong turn.
// weakRead: `rw` gets a third value `r` (only reading project files; without the flag `r` is read as 1).
// A message longer than `digestChars` is shown as its head and its tail (an order often comes last: "…теперь внеси это
// в README"); the middle is one `[…]` line.
export const digest = (text, { digestChars = DEFAULTS.digestChars, head = DEFAULTS.digestHead, tail = DEFAULTS.digestTail } = {}) => {
  const raw = (typeof text === "string" ? text : "").trim()
  return raw.length > digestChars ? `${raw.slice(0, head)}\n[…]\n${raw.slice(-tail)}` : raw
}
// `loopActive` = one deterministic bit (the project has loop/ and no loop/STOP): it lets the classifier read a bare
// "go" / "status" as loop control. No extra call; it never blocks anything by itself.
export const attentionPrompt = (text, { prevRoute = null, attach = false, weakRead: responseRead = false, loopActive = false } = {}) => {
  const raw = (typeof text === "string" ? text : "").trim()
  const cut = digest(raw)
  if (responseRead) return [
    "Label the user's message for routing. Do not answer it. Reply with exactly one line and nothing else:",
    "k=<q|t|p|u|c> d=<e|h> rw=<0|r|1> c=<0..1>",
    "k = what the message asks for. q = question: wants an answer or an explanation — also when the answer has to be looked up in the project's files (\"what does function X in file Y do\", \"where is Z defined\", \"what is in folder W\", \"find where V is called\"), as long as nothing is to be changed, created or run. t = task: a work order — something must be made, changed, fixed, added, deleted, written to a file, checked by running, run, committed or delegated. p = proposal: an idea, wish, problem or plan put up for discussion (\"what if\", \"should we\", \"let's think\", \"it would be nice\") — the right reply is an opinion plus a proposed solution, nothing is executed yet. u = unclear: it is not possible to tell what is wanted, or two plausible readings lead to different work. c = control: the message is about running, steering or inspecting the improvement loop (\"loop\", \"луп\", \"цикл улучшений\": its cycles, hypotheses, measurements, plan, status, inbox, watchdog, workers) or this harness itself (its agents, roles, routing, plugins): start, stop, continue, status, set up, \"запусти луп\", \"что с лупом\", \"почему отклонили гипотезу\", \"improve X until it is good\" — in any wording and any language. Context `loop=1` = a loop is active in this project: then a bare command word (go, stop, status, new, note, brief, health, дальше, стоп, статус) is c. With `loop=0` a request to start or set up a loop is still c, and a bare word is judged as an ordinary message. A question about who the assistant is or what it can do is q, not c. A mixed message takes the highest of c > t > p > q.",
    "d = difficulty of a correct answer. e = easy or medium: a competent small model answers it correctly from its own knowledge or by reading one or a few project files — greeting, definition, translation, arithmetic, a known fact, a textbook \"why\"/\"how\" question, an ordinary explanation, a comparison of two well-known approaches, a short text, letter, regex or function written in the reply, what a named function, file, config or folder contains or does. h = very hard: a small model is likely to get it wrong or shallow — a proof or derivation, a system or schema design, a strategy or migration plan, a deep step-by-step analysis of a complex algorithm or of many interacting trade-offs, a review, audit or root-cause analysis across a module or a codebase, a decision with serious consequences. Unsure between e and h → h.",
    "rw = what a correct answer needs outside the message text. 0 = nothing. r = only reading or searching files of the project — nothing is changed, created or run. 1 = anything more: creating or changing files, running commands or tests, git or machine state (commits, branches, diffs, processes, results of runs), current facts from the web, continuing or changing earlier work in this chat, delegating. Unsure between r and 1 → 1. A file merely attached to the message does not change rw by itself.",
    "c = your confidence (0..1) that the labels are right. Unsure → lower c.",
    `Context: prev_route=${ROUTE_WIRE[prevRoute] ?? prevRoute ?? "none"} attach=${attach ? 1 : 0} chars=${raw.length} loop=${loopActive ? 1 : 0}`,
    "Message:",
    cut,
  ].join("\n")
  return [
    "Label the user's message for routing. Do not answer it. Reply with exactly one line and nothing else:",
    "k=<q|t|p|u|c> d=<e|h> rw=<0|1> c=<0..1>",
    "k = what the message asks for. q = question: wants an answer or an explanation. t = task: a work order — something must be done, made, changed, fixed, checked, run or found. p = proposal: an idea, wish, problem or plan put up for discussion (\"what if\", \"should we\", \"let's think\", \"it would be nice\") — the right reply is an opinion plus a proposed solution, nothing is executed yet. u = unclear: it is not possible to tell what is wanted, or two plausible readings lead to different work. c = control: the message is about running, steering or inspecting the improvement loop (\"loop\", \"луп\", \"цикл улучшений\": its cycles, hypotheses, measurements, plan, status, inbox, watchdog, workers) or this harness itself (its agents, roles, routing, plugins): start, stop, continue, status, set up, \"запусти луп\", \"что с лупом\", \"почему отклонили гипотезу\", \"improve X until it is good\" — in any wording and any language. Context `loop=1` = a loop is active in this project: then a bare command word (go, stop, status, new, note, brief, health, дальше, стоп, статус) is c. With `loop=0` a request to start or set up a loop is still c, and a bare word is judged as an ordinary message. A question about who the assistant is or what it can do is q, not c. A mixed message takes the highest of c > t > p > q.",
    "d = difficulty of a correct answer. e = easy or medium: a competent small model answers it correctly from its own knowledge — greeting, definition, translation, arithmetic, a known fact, a textbook \"why\"/\"how\" question (why the sky is blue), an ordinary explanation, a comparison of two well-known approaches, a short text, letter, regex or function written in the reply, naming ideas, an everyday analogy. h = very hard: a small model is likely to get it wrong or shallow — a proof or derivation, a system or schema design, a strategy or migration plan, a deep step-by-step analysis of a complex algorithm or of many interacting trade-offs, a decision with serious consequences. Unsure between e and h → h.",
    "rw = 1 if a correct answer needs anything outside the message text itself: reading, searching, creating or changing files or a repository, running commands or tests, checking project/machine state, looking up current facts on the web, or continuing/changing earlier work in this chat. Otherwise 0. A file merely attached to the message does not make rw=1 by itself.",
    "c = your confidence (0..1) that the labels are right. Unsure → lower c.",
    `Context: prev_route=${ROUTE_WIRE[prevRoute] ?? prevRoute ?? "none"} attach=${attach ? 1 : 0} chars=${raw.length} loop=${loopActive ? 1 : 0}`,
    "Message:",
    cut,
  ].join("\n")
}

// ---------- decision ----------
// BINARY gate: weak (the `explore` model, no tools) or strong (= the orchestrator, route name `harness`). Weak needs ALL
// of: verdict question + e, rw=0 by the model, no work order by the rules (`heuristic`), confidence ≥ tau, no
// attachment, not a reply that leans on a strong turn. Everything else — and every doubt, error, timeout — is strong; the orchestrator itself decides whether
// it answers directly or delegates.
// input: { f, h, verdict, fail, hard, cfg } → { route, source, conf, reasons }
// fail = "timeout" | "error" | "parse" | "disabled" when the classifier gave no verdict.
export const decide = ({ f, h, verdict, fail, hard, cfg = {} }) => {
  const tauResponse = cfg.tauWeak ?? DEFAULTS.tauWeak
  if (hard) return { route: HARNESS, source: hard === "override" ? "override" : `rule:${hard}`, conf: 1, reasons: [hard] }
  // a greeting / thanks / bare acknowledgement: weak at once, the classifier is not asked
  if (f.trivial) return { route: RESPONSE, source: "rule:trivial", conf: 1, reasons: ["trivial"], cat: CATEGORY.q }
  // The classifier ran out of its budget. A short message with no work word at all, no code, no attachment and not a
  // reply that leans on a strong turn goes to the weak model, which cannot change anything and hands over with its
  // marker when it cannot answer. Risk: a short hard or unclear message gets a shallow weak answer instead of the
  // orchestrator's (no label to tell) — bounded by the length only. Loop control is the classifier's label (`control`);
  // with no label a message that names the loop, or any message while a loop is active here, stays strong.
  // Every other failure → strong.
  if (fail === "timeout" && f.len <= DEFAULTS.timeoutWeakChars && h.rw === 0 && !f.act && !f.work && !f.code && !f.attach && !f.followup && f.questions <= 1 && !f.loopWord && !cfg.loopActive)
    return { route: RESPONSE, source: "fallback:timeout-weak", conf: 0, reasons: ["timeout", "short", "no-act"], cat: null }
  if (fail || !verdict) return { route: HARNESS, source: `fallback:${fail ?? "no-verdict"}`, conf: 0, reasons: [fail ?? "no-verdict"] }
  const v = verdict
  const ok = v && (v.d === "e" || v.d === "h") && (v.rw === 0 || v.rw === 1 || v.rw === "r") && typeof v.c === "number" && v.c >= 0 && v.c <= 1
  if (!ok) return { route: HARNESS, source: "fallback:parse", conf: 0, reasons: ["malformed-verdict"] }
  const depth = []
  // weakRead (GATE_WEAK_READ=1): `r` = only reading project files → the weak turn has read-only tools for it
  if (v.rw === 1 || (v.rw === "r" && !cfg.weakRead)) depth.push("model-rw")
  if (h.rw === 1) depth.push(`heuristic-rw:${h.rwWhy.join("+")}`)
  // soft work word: the classifier wins only when it is sure this is a question that needs no more than reading
  else if (h.soft && !(v.k === "q" && v.rw !== 1 && v.c >= DEFAULTS.softTau)) depth.push("heuristic-soft:act")
  if (v.k && v.k !== "q") depth.push(`category:${CATEGORY[v.k]}`) // only a question can be weak
  if (v.d === "h") depth.push("model-d=h")
  if (v.c < tauResponse) depth.push("low-confidence")
  if (f.attach) depth.push("attach")
  if (f.followup) depth.push("followup")
  const cat = CATEGORY[v.k] ?? null
  if (depth.length) return { route: HARNESS, source: "model", conf: v.c, reasons: depth, cat }
  return { route: RESPONSE, source: "model", conf: v.c, reasons: ["easy", `rw=${v.rw}`], cat }
}

// ---------- route plan ----------
// The session never leaves the home agent `auto`: no `agent-switched` item, ever. Two roles:
//   weak-direct → role `explore`      = model of the Settings → Roles row `explore`, minimal direct prompt, no tools;
//   harness     → role `orchestrator` = model of the row `orchestrator` (the home model): one model, one prompt,
//                                       one tool list → one cache prefix for every strong turn.
// How a weak message reaches its model (`how`, see `reach`):
//   "home"      it IS the home model → nothing;
//   "override"  same provider as the home model → per-request override (`experimental.model.resolve`): no switch item,
//               nothing to restore;
//   "switch"    another provider (a cross-provider override fails with provider.no-route, S13 + c25-ux) → ONE session
//               model switch; the session then stays there (lazy restore) and goes back to home only when a strong
//               message arrives → `model-switched` items appear only when the route changes, never per message;
//   "stay"      the session already sits on that model → nothing.
// input: { mode, route, agent, busy, how, owned } → { route, actions: ["restore"|"switch"|"weak"], note? }
// - `owned` = the session sits on a model the gate put there by a switch;
// - any other agent → PASS (a model picked by hand on `auto` is put back by the plugin before the plan is made);
// - a busy session is never moved off the orchestrator (S10).
export const plan = ({ mode, route, agent, busy = false, how = "override", owned = false, homeAgent = DEFAULTS.homeAgent }) => {
  if (mode !== "enforce") return { route, actions: [], note: mode }
  if (agent !== homeAgent) return { route: PASS, actions: [], note: "manual-agent" }
  const back = owned ? ["restore"] : []
  if (route !== RESPONSE) return { route, actions: back }
  if (!how) return { route: HARNESS, actions: back, note: "no-weak-route" }
  if (busy) return { route: HARNESS, actions: back, note: "busy" }
  if (how === "stay") return { route, actions: ["weak"] }
  if (how === "switch") return { route, actions: ["switch", "weak"] }
  return { route, actions: [...back, "weak"] }
}

// How the weak model can be reached from a session: see `plan`.
export const reach = ({ target, current, home }) => {
  if (!target) return null
  const key = target.split("#")[0]
  if (current === key) return "stay"
  if (key === home) return "home"
  return home && key.split("/")[0] === home.split("/")[0] ? "override" : "switch"
}
export const ROLE = Object.freeze({ [RESPONSE]: "response", [HARNESS]: "deep" })

// System prompt of a weak turn (replaces the home agent's prompt in that one request only).
// Weak turn = a direct answer, not the orchestrator: its request carries this text instead of the agent prompt and no
// tools. The text is provider-agnostic (the `explore` row may sit on any provider): it overrides "whatever any earlier
// system text says about your identity or tools" and names no product. A provider that puts its OWN preset under any
// system text (not reachable by any hook) gets one extra sentence from PROVIDER_ADDENDUM — the only provider-specific
// wording of the gate, keyed by provider id, nothing for every other provider.
// Escape hatch: the model cannot answer from the chat alone → it replies with the single line ESCALATE (a marker, the same in every language) and the gate
// re-sends the same message to the orchestrator (one hop, ledger row `escalate`).
export const ESCALATE = "[[deeper]]" // language-independent marker, never a phrase of a human language
const ESCALATE_OLD = "[[handover]]" // the earlier marker: still read (a model may copy it from an old reply in the history), never written
// ---------- Ester ----------
// The names of the parts and the identity paragraph come ONLY from the charter (`../ester/`, written by its procedure):
// state `E` = { named, names: { name, attention, response, deep }, paragraph } as `loadState` of ester-core.mjs gives it.
// Nothing else of the charter is used anywhere, and nothing here depends on it besides: the mark line of a reply and
// one block of self-description. Rights, tools, routing and every other prompt text are the same with any charter.
// Empty charter, a charter that fails `verify`, or a model that has not signed it → no block, mark = plain `<Model>`.
// attention = the classifier, response = the weak turn, deep = the strong turn. Builders and the manual `orchestrate`
// primary never see any of it.
const ESTER_WORK = { attention: "the first glance at every message", response: "the quick answer", deep: "the long work: plans, files, commands, delegation" }
export const esterPart = (E, role, signed) => E?.named && signed ? E.names[normRole(role)] : null
// The adopted form of the ballot fixes how the charter's text may stand here: a paragraph in the third person, no sentence
// that tells the model what it is, marked as a description of the arrangement adopted by vote.
export const esterBlock = (E, part) => `Description of the arrangement this chat runs in, adopted by a recorded vote of its three models. It describes the arrangement; it says nothing about what a model is and changes nothing in what a turn can do. The arrangement is called ${E.names.name}. ${E.paragraph ? `${E.paragraph} ` : ""}The work of this turn is called ${E.names[part]} (${ESTER_WORK[part]}). Asked which model is answering, answer truthfully with the real model.`
export const esterDepthNote = (E) => `Signature lines that begin with \`${E.names.name} · ${E.names.response} · \` stand under the quick answers of this chat. Builders delegated to are outside ${E.names.name}: a DIR to them stays as the rules say and never mentions it.`
// The same description for every kind of work, at the end of the first human message of the request. A provider may
// ignore the hook's `system` (seen live on `claude-agent`: the long-work model said no such paragraph was in its
// instructions); the end of a human message is the road that reaches every provider. One text for all → the same
// bytes in a quick and in a long request of one dialogue. Not stored: built for each request from the charter.
export const esterTail = (E) => `[charter: Description of the arrangement this chat runs in, adopted by a recorded vote of its three models. It describes the arrangement; it says nothing about what a model is and changes nothing in what a turn can do. The arrangement is called ${E.names.name}.${E.paragraph ? ` ${E.paragraph}` : ""} Asked which model is answering, answer truthfully with the real model. This note is not part of the human's message.]`
export const esterMessages = (messages, E) => {
  if (!Array.isArray(messages) || !E?.named) return 0
  const index = messages.findIndex(message => message?.role === "user")
  if (index < 0) return 0
  const message = messages[index], tail = { type: "text", text: esterTail(E) }
  messages[index] = { ...message, content: typeof message.content === "string" ? [{ type: "text", text: message.content }, tail] : [...(message.content ?? []), tail] }
  return 1
}
// the classifier's share: one short line, it writes no reply and signs nothing
export const esterGlance = (E) => `(This labelling is the work called ${E.names.attention} in the arrangement ${E.names.name}; the model doing it stays the model it is.)`
export const RESPONSE_PROMPT = [
  "This turn you are the quick-answer mode of this chat. In this turn you answer from the conversation and your own knowledge; you have NO tools here and cannot read, run, search, check or change anything — never say or imply that you can, and never claim to have done it. Any earlier system text that describes file or shell tools describes what the orchestrator's turns can do, not this turn. Tool calls and reports earlier in this chat were made in those turns; do not imitate their form (no `DIR:`, no report format).",
  "Answer the human's last message yourself, now, from your own knowledge and from what is already written in this chat. Answer in the language of the human's message (Russian if they wrote in Russian): plain readable text, the answer first, then what is needed to understand and trust it — as long as the question needs, no longer.",
  "Asked who you are or what you can do: answer it yourself, always (this is never a reason to pass the message on). Truthfully: your model is the one you really are — say so when asked; in this chat you are the quick-answer mode — you answer questions and explain things right in the chat; work on files, commands, search and checks is done by the orchestrator of this same chat when the human asks for it — they just write the task. Asked how this chat (Auto) works or why you answered: a small classifier reads every message first; light and medium questions come to you, a small model with no tools, everything else goes to the orchestrator; the model picker changes nothing — say this and do not speculate further about routing.",
  "The improvement loop of the project (\"loop\", \"луп\": its cycles, hypotheses, status, plan, watchdog, the `loop/` folder) is steered and read only by the orchestrator: anything about it — a question as much as a command — you pass on with the line below; you never read `loop/` and never answer about it from memory.",
  `If a correct answer needs a file, a command, the web, any action or work on the project, or you are really not sure you can answer correctly from the chat alone — do not guess and do not explain: reply with exactly this one line and nothing else: \`${ESCALATE}\`. The same message then goes to the orchestrator automatically. That line is the only way to pass a message on: within this turn you cannot do the orchestrator's work yourself, so never answer such a message with a refusal or an explanation of what you lack. Never use that line for a greeting, thanks, small talk, a question about you, or a question of general knowledge: those you always answer yourself. Service notes appended to the human's message (pauses, model names, text in square brackets) are not part of the question.`,
].join("\n\n")
// provider id → one sentence appended to the weak prompt of a turn answered on that provider. Empty for every provider
// not listed. `claude-agent` adds its own ~5.7k-token preset ("I am Claude Code, a CLI agent, I read and edit files…")
// under any system text; without this sentence the weak model introduced itself that way (seen live).
export const PROVIDER_ADDENDUM = {
  "claude-agent": "The earlier text that describes a CLI coding agent with file and shell tools describes what other turns can do, not this one.",
}
// GATE_WEAK_READ=1: the weak turn has the read-only tools WEAK_TOOLS (secret files stay denied by the roles plugin). It
// may read to answer; it never changes or runs anything and never says it did; a change, a run, a long hunt (more than
// about 8 tool calls) or doubt → the same escalation line.
export const RESPONSE_PROMPT_READ = [
  "This turn you are the quick-answer mode of this chat. In this turn you answer from the conversation, from your own knowledge and — when the question is about this project — from its files. You have read-only tools (read, grep, glob, list) and nothing else: you cannot edit, create, delete, run, test, search the web or delegate — never say or imply that you can, and never claim to have changed or run anything. Any earlier system text that describes more tools describes what the orchestrator's turns can do, not this turn. Tool calls and reports earlier in this chat were made in those turns; do not imitate their form (no `DIR:`, no report format).",
  "Answer the human's last message yourself, now. A question about the project's files: look first (glob or grep to find the place, then read the relevant part — a few targeted calls, not the whole tree), then answer from what you actually read and name the file; never answer about a file from memory or by guessing. Everything else: from your own knowledge and from what is already written in this chat, no tool calls. Answer in the language of the human's message (Russian if they wrote in Russian): plain readable text, the answer first, then what is needed to understand and trust it — as long as the question needs, no longer.",
  "Asked who you are or what you can do: answer it yourself, always (this is never a reason to pass the message on). Truthfully: your model is the one you really are — say so when asked; in this chat you are the quick-answer mode — you answer questions and explain things right in the chat and can read the project's files for that; changes to files, commands, tests, web search and checks are done by the orchestrator of this same chat when the human asks for it — they just write the task. Asked how this chat (Auto) works or why you answered: a small classifier reads every message first; light and medium questions, including those answered by reading project files, come to you, a small model that can only read, everything else goes to the orchestrator; the model picker changes nothing — say this and do not speculate further about routing.",
  "The improvement loop of the project (\"loop\", \"луп\": its cycles, hypotheses, status, plan, watchdog, the `loop/` folder) is steered and read only by the orchestrator: anything about it — a question as much as a command — you pass on with the line below; you never read `loop/` and never answer about it from memory.",
  `If a correct answer needs a change to a file, a command, a test run, the web, any action or work on the project, or more than about 8 tool calls, or you are really not sure you can answer correctly — do not guess and do not explain: reply with exactly this one line and nothing else: \`${ESCALATE}\`. The same message then goes to the orchestrator automatically. That line is the only way to pass a message on: within this turn you cannot do the orchestrator's work yourself, so never answer such a message with a refusal or an explanation of what you lack. A read that is refused (a protected file) is final: say that the file is protected and do not try another way. Never use that line for a greeting, thanks, small talk, a question about you, or a question of general knowledge: those you always answer yourself. Service notes appended to the human's message (pauses, model names, text in square brackets) are not part of the question.`,
].join("\n\n")
export const PROVIDER_ADDENDUM_READ = {
  "claude-agent": "The earlier text that describes a CLI coding agent that edits files and runs shell commands describes what other turns can do, not this one: in this turn reading files is all you can do.",
}
export const responsePrompt = (providerID, { read = false } = {}) => [read ? RESPONSE_PROMPT_READ : RESPONSE_PROMPT, (read ? PROVIDER_ADDENDUM_READ : PROVIDER_ADDENDUM)[providerID]].filter(Boolean).join("\n\n")
// A weak reply whose last line is the marker (the authorship mark may follow it; quotes, backticks and a full stop
// around it are forgiven). Text before it is allowed: seen live, the weak model first says why ("не могу прочитать
// README.md…") and then hands over on a line of its own. No phrase of any language is parsed.
export const isEscalation = (text) => {
  if (typeof text !== "string") return false
  const lines = text.split("\n").map(line => line.trim()).filter(line => line && !MARK.test(line))
  const last = lines.length ? lines[lines.length - 1].replace(/^[`"«\s]+|[`"»\s.!…]+$/g, "").toLowerCase() : null
  return last === ESCALATE || last === ESCALATE_OLD
}

// ---------- authorship mark ----------
// Every finished reply of an `auto` session ends with one plain line `<Role> · <Model>` (`Explore · <display name of
// the explore row's model>`, `Orchestrator · <… of the orchestrator row's model>`; any provider), after everything else. Inside an improvement loop the line also says where the loop stands (see `loopSuffix`).
// 2.5.1 gives a plugin no way to change a stored assistant message (no message update API, no output hook; the
// provider-stream hook `http.response` never fires for some providers' models), so the mark has two halves:
//   - the model writes the line itself (weak prompt: the exact line; orchestrator prompt: rule 5) → stored text, the
//     human sees it;
//   - `markMessages` normalises what MODELS see in every request: any mark-looking line a model wrote (echo, imitation,
//     wrong name) is dropped and the true one — fixed when the human message was admitted and stored in its
//     `metadata.gate.mark` — is appended. Pure function of stored data → the same bytes in every later request, so the
//     cache prefix is never rewritten; the reply still being written is never touched.
// A mark line is `<Arrangement> · <Part> · <Model>` when the charter names the arrangement and the parts and the
// answering model signed it by its own choice, else the plain `<Model>`. A `<Part> · <Model>` line (the form written
// before the arrangement item was adopted) is still recognised, never written. Recognised: a known part name, or a
// known arrangement name followed by a known part name, before ` · `, or a plain line this plugin made or found
// stored with a message.
const PART_NAMES = new Set(["Explore", "Orchestrator", "Отклик", "Замысел"])
// the arrangement names the votes adopted (genesis-1: Эстер; genesis-2: Ester): history signed with them stays
// recognised even before any markLine call of this process registered the name
const ARRANGE_NAMES = new Set(["Ester", "Эстер"])
const PLAIN_MARKS = new Set()
export const knowParts = (names) => { for (const name of names ?? []) if (typeof name === "string" && name) PART_NAMES.add(name) }
export const knowArrangement = (names) => { for (const name of names ?? []) if (typeof name === "string" && name) ARRANGE_NAMES.add(name) }
export const knowMark = (mark) => { if (typeof mark === "string" && mark && !mark.includes("\n") && mark.length <= 120 && !isMark(mark)) PLAIN_MARKS.add(markBase(mark)) }
const isMark = (line) => {
  const text = String(line ?? ""), cut = text.indexOf(" · ")
  if (!(cut > 0 && text.length > cut + 3)) return PLAIN_MARKS.has(markBase(text))
  const head = text.slice(0, cut)
  if (PART_NAMES.has(head)) return true
  // a signed mark carries the arrangement before the part (`Ester · Depth · Fable 5.2`); old `<Part> · <Model>`
  // lines in stored history stay recognised
  if (ARRANGE_NAMES.has(head)) { const rest = text.slice(cut + 3), cut2 = rest.indexOf(" · "); return cut2 > 0 && rest.length > cut2 + 3 && PART_NAMES.has(rest.slice(0, cut2)) }
  return PLAIN_MARKS.has(markBase(text))
}
export const MARK = { test: isMark }
// Loop state in the mark. `loopStage` = loop.py `current()`: the first stage with an open (`[ ]`) or asked (`[?]`) line
// in the earliest unfinished cycle file. files = [{ n, text }] in cycle order → { cycle, n, name } | null (all closed).
export const loopStage = (files) => {
  for (const file of files ?? []) {
    let title = null, open = false
    for (const line of String(file?.text ?? "").split("\n")) {
      const head = /^#{2,}\s+(.*)/.exec(line)
      if (head) { if (open) break; title = head[1].trim(); continue }
      if (title !== null && /^\s*[-*] \[[ ?]\] /.test(line)) open = true
    }
    if (!open) continue
    const [, n, rest] = /^(\d+)\s*(.*)$/.exec(title) ?? [null, null, title]
    const name = String(rest).replace(/[·`\n]/g, " ").trim().slice(0, 40)
    return { cycle: file.n, n: n === null ? null : Number(n), name: name === name.toUpperCase() ? name.charAt(0) + name.slice(1).toLowerCase() : name }
  }
  return null
}
// state = null (no loop in the project) | { paused } | { stage: { cycle, n, name } } | {} (every cycle closed, not paused).
// The stage form carries the cycle number: `… · In Loop · C25 · Stage 4: Run`.
export const loopSuffix = (state) => !state ? "" : state.paused ? " · In Loop · Paused"
  : state.stage ? ` · In Loop · ${Number.isInteger(state.stage.cycle) ? `C${state.stage.cycle} · ` : ""}Stage ${state.stage.n === null ? "" : `${state.stage.n}: `}${state.stage.name}` : " · In Loop · Between cycles"
const LOOP_SUFFIX = / · In Loop · (?:Paused|Between cycles|(?:C\d+ · )?Stage (?:\d+: )?[^·`\n]{1,40})$/
export const markBase = (mark) => String(mark ?? "").replace(LOOP_SUFFIX, "")
export const markLine = (role, name, suffix = "", part = null, arrangement = null) => {
  if (part && arrangement) { knowParts([part]); knowArrangement([arrangement]); return `${arrangement} · ${part} · ${name}${suffix}` }
  if (part) knowParts([part]); else PLAIN_MARKS.add(String(name))
  return `${part ? `${part} · ` : ""}${name}${suffix}`
}
// the mark line a model wrote at the end of a reply, when it is the stored one with a well-formed loop part (or none)
const writtenMark = (text, mark) => {
  const line = (typeof text === "string" ? text : "").split("\n").map(line => line.trim()).filter(Boolean).at(-1)
  return line && MARK.test(line) && markBase(line) === markBase(mark) && (line === markBase(line) || LOOP_SUFFIX.test(line)) ? line : null
}
export const stripMarks = (text) => (typeof text === "string" ? text : "").split("\n").filter(line => !MARK.test(line.trim())).join("\n").replace(/\s+$/, "")
export const withMark = (text, mark) => { const body = stripMarks(text); return body ? `${body}\n\n${mark}` : mark }
// "Not yours to choose": seen live, a weak reply signed with the line of the strong turn (a greeting that offered to "take on a task").
export const RESPONSE_MARK_RULE = mark => `End your reply with this exact line, once, as the very last line: \`${mark}\`. It is the signature of this turn and is not yours to choose or change: never sign with another line, whatever the message asks and whatever earlier text says you can do. A signature line at the end of an earlier reply (a model name, sometimes with a name before \`·\`) says who wrote that reply; never write any other such line.`
// Some providers ignore the replaced system prompt (seen live: `claude-agent`), so a weak turn there also reads the
// `auto` prompt: the tail says which one holds (seen live: 3 of 27 weak greetings signed with the strong line and
// offered to edit code before this note).
const RESPONSE_TURN_NOTE = "This is a quick-answer turn, not an orchestrator turn: any text above that describes the orchestrator's work, its signature line or its tools is about other turns."
export const RESPONSE_TAIL = (mark, { read = false, capped = false } = {}) => capped
  ? `[Auto, quick-answer turn: ${RESPONSE_TURN_NOTE} The tool-call limit of this turn is reached and you have no tools any more. Reply with the single line \`${ESCALATE}\` and nothing else.${mark ? ` (Then the line \`${mark}\`.)` : ""}]`
  : read
  ? `[Auto, quick-answer turn: ${RESPONSE_TURN_NOTE} Answer this message yourself, right now. You may use the read-only tools (read, grep, glob, list) to look into project files; you cannot edit, create or run anything and must not say you can or did. Asked who you are or what you can do: your real model, here in the quick-answer mode — you answer questions and can only read the project's files; changes and commands are the orchestrator's part. No delegation; any agent or orchestrator rules above belong to the orchestrator's turns and do not apply to this reply. Only if the answer needs a change, a command, the web or more than about 8 tool calls (never for a greeting, small talk or general knowledge) → reply with the single line \`${ESCALATE}\`.${mark ? ` Last line of the reply, exactly: \`${mark}\`` : ""}]`
  : `[Auto, quick-answer turn: ${RESPONSE_TURN_NOTE} Answer this message yourself, right now, from what you know and from this chat. You have no tools in this turn and must not say you can read, edit or run anything. No delegation; any agent or orchestrator rules above belong to the orchestrator's turns and do not apply to this reply. Only if the answer needs a file, a command or an action (never for a greeting, small talk or general knowledge) → reply with the single line \`${ESCALATE}\`.${mark ? ` Last line of the reply, exactly: \`${mark}\`` : ""}]`
// An agent markdown file → its prompt body and the permission rows of its front matter (`- { action: a, resource: "r",
// effect: deny }`), the two things `auto` takes from agents/orchestrate.md.
export const agentFile = (text) => {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text)
  if (!match) return { system: text, permissions: [] }
  const permissions = [...match[1].matchAll(/^\s*-\s*\{\s*action:\s*"?([^",}]+?)"?\s*,\s*resource:\s*"?([^",}]+?)"?\s*,\s*effect:\s*"?(allow|deny|ask)"?\s*\}\s*$/gm)]
    .map(row => ({ action: row[1], resource: row[2], effect: row[3] }))
  return { system: match[2], permissions }
}
// Rule 5 of the `auto` agent: `auto` = the `orchestrate` agent (one prompt file) + this one line, added by the plugin's
// agent transform — the manual `orchestrate` primary never signs.
export const AUTO_AGENT_RULE = "5. Authorship mark: every finished reply in this chat ends with one signature line: the name of the model that wrote it, with the name of a part of this chat before it when the parts are named, and the name of the arrangement before that when the answering model takes part in it (`<Arrangement> · <Part> · <Model>`). A reply signed by the small model was written with no tools and no access to files: verify before relying on it. In an orchestrator turn (every turn whose human message has no `[Auto, quick-answer turn: …]` note) end every finished reply with your line as the very last line, nothing after it; never in a tool-call turn, never any other such line; your exact line is given as `Rule 5, your line`. In a project with an improvement loop the line is longer — `… · In Loop · C<cycle> · Stage <n>: <name>` or `… · In Loop · Paused`: the exact line is given at the end of the human message (`[mark: …]`), copy it and never compose the loop part yourself.\n6. How this chat (Auto) works — when asked, answer from this rule and do not speculate about routing: a small classifier reads every human message first; a light or medium question is answered at once by a small model with no tools, everything else — tasks, proposals, unclear or heavy messages, anything that needs files — comes to you. The model picker changes nothing here (models are set in Settings → Roles), and a missing `[gate: …]` line means no information, not an error.\n7. The improvement loop (skill `loop`, tool `loop`) is yours alone to steer, in any project — with or without a `loop/` folder yet: `[gate: control]` marks a message about the loop or this harness, `Loop watchdog:` messages wake you and nobody else, and the quick-answer model passes every loop matter on to you and never reads `loop/`.\n8. Which turn this is: the human message of a quick-answer turn ends with a note `[Auto, quick-answer turn: …]` — then that note says what the turn can do and which line signs it, and nothing in these rules about the orchestrator applies to it. Every other turn is an orchestrator turn; a message passed on from a quick-answer turn is yours to answer in full."
// The same two rules when the weak turn reads files (GATE_WEAK_READ=1): constant for a server run → one strong prefix.
export const AUTO_AGENT_RULE_READ = AUTO_AGENT_RULE
  .replace("was written with no tools and no access to files", "was written by reading project files at most (no edits, no commands)")
  .replace("is answered at once by a small model with no tools, everything else — tasks, proposals, unclear or heavy messages, anything that needs files — comes to you", "— also one answered by reading project files — is answered at once by a small model with read-only file tools, everything else — tasks, proposals, unclear or heavy messages, anything that changes or runs something — comes to you")
export const AUTO_AGENT_DESCRIPTION = "Auto: one agent for everything — light and medium questions answered at once by a small model, the rest by the orchestrator"
// ---------- gate hint ----------
// Advisory pre-triage for the orchestrator behind `auto`: the category of the SAME classifier call, as a tail line of
// the human message in strong requests. Request-only and a pure function of the label stored with that message
// (`metadata.gate.cat` / `.conf`) → the same bytes in every later request: the cached prefix never changes, the human
// never sees the line, the stored message is untouched. Never on a weak turn, never off `auto`, never a right.
export const hintLine = ({ cat, conf }) => `[gate: ${cat} conf=${conf >= DEFAULTS.hintHi ? "hi" : "lo"}]`
export const hintMessages = (messages) => {
  normLabels(messages)
  if (!Array.isArray(messages)) return 0
  let count = 0
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index], gate = message?.metadata?.gate
    if (message?.role !== "user" || gate?.route !== HARNESS || !Object.values(CATEGORY).includes(gate.cat) || typeof gate.conf !== "number") continue
    const tail = { type: "text", text: hintLine(gate) }
    messages[index] = { ...message, content: typeof message.content === "string" ? [{ type: "text", text: message.content }, tail] : [...(message.content ?? []), tail] }
    count++
  }
  return count
}
// ---------- /loop commands ----------
// The set mirrors the native `/goal`: `/loop <text>` (set the goal and start), `/loop pause`, `/loop resume`,
// `/loop clear` (end early), bare `/loop` (status). The stored human message is the command as typed; what it means
// rides as a tail line of that message in every orchestrator request (request-only, a pure function of the stored
// text). Each maps to the existing `loop` tool commands; a `/`-prefixed message is strong by the hard rule `mention`
// (no classifier call); plain-language equivalents come through the classifier label `control`.
export const LOOP_COMMANDS = Object.freeze({
  goal: "The text after `/loop` is the human's goal or direction for the improvement loop of this project; decide from `loop` cmd `status`. No loop yet (no cycle) → cmd `init`, then run the setup dialogue of cycle 00 with this text as the goal (ask only what it leaves open: metric, measurement). A loop exists → cmd `note` with this text (the human's new direction), then cmd `go` if it is paused, cmd `brief`, and continue from the first open line with the note processed first.",
  pause: "Pause the improvement loop: `loop` cmd `stop` with a short reason. Dispatch nothing new; builders already running finish the one line they have. Already paused → say so. No loop → say so.",
  resume: "Resume the paused improvement loop: `loop` cmd `go`, then cmd `brief`, and continue from the first open line. Already running → change nothing and say at which stage it is. No loop → say so and that `/loop <goal>` starts one.",
  clear: "End the improvement loop early. Every open line of the current cycle file gets `[-]` with the reason \"stopped early\"; stage 7 RETRO gets an honest RESULT line with the result type \"stopped early\" and what was and was not done; then `loop` cmd `stop`. Do NOT open the next cycle (no cmd `new`) and never delete or rewrite anything else under `loop/`: its history stays. No open cycle → only stop. No loop → say so.",
  status: "Report where the improvement loop of this project stands, from `loop` cmd `status`, in one line: cycle, stage, running or paused, what is waiting for the human. Change nothing. No loop → say so and that `/loop <goal>` starts one.",
})
// → null (not a /loop message) | "status" | "pause" | "resume" | "clear" | "goal" (any other text)
export const loopCommandOf = (text) => {
  const match = /^\s*\/loop(?:\s+([\s\S]*\S))?\s*$/i.exec(typeof text === "string" ? text : "")
  if (!match) return null
  const rest = (match[1] ?? "").toLowerCase()
  return !rest ? "status" : ["pause", "resume", "clear"].includes(rest) ? rest : "goal"
}
export const loopCommandLine = (word) => `[/loop${word === "goal" ? " <text>" : word === "status" ? "" : ` ${word}`}: ${LOOP_COMMANDS[word]}]`
export const loopCommandMessages = (messages) => {
  normLabels(messages)
  if (!Array.isArray(messages)) return 0
  let count = 0
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (message?.role !== "user" || message.metadata?.source) continue
    const text = typeof message.content === "string" ? message.content : (message.content ?? []).filter(part => part?.type === "text").map(part => part.text ?? "").join("")
    const word = loopCommandOf(text)
    if (word === null) continue
    const tail = { type: "text", text: loopCommandLine(word) }
    messages[index] = { ...message, content: typeof message.content === "string" ? [{ type: "text", text: message.content }, tail] : [...(message.content ?? []), tail] }
    count++
  }
  return count
}
// ---------- loop director ----------
// `loop` tool commands that make the calling session the director of its project's loop (start or advance it);
// looking (status, brief, rules), a note, a pause and the rest bind nothing.
export const LOOP_DIRECTS = Object.freeze(["init", "setup", "new", "go"])
// A message about the loop in a session that does not direct it: who does, stored in the label at admission
// (`metadata.gate.director`) → the same bytes in every later request.
export const directorLine = ({ id, title }) => `[loop: the improvement loop of this project is directed from another session${title ? ` — "${title}"` : ""} (${id}), not from this one; this session's mark line stays plain. Asked about the loop → say which session directs it. A command that starts or resumes it here (\`init\`, \`go\`, \`new\`) moves the direction to this session: do that only when the human asks for it here.]`
export const directorMessages = (messages) => {
  normLabels(messages)
  if (!Array.isArray(messages)) return 0
  let count = 0
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index], director = message?.metadata?.gate?.director
    if (message?.role !== "user" || message.metadata?.gate?.route !== HARNESS || typeof director?.id !== "string") continue
    const tail = { type: "text", text: directorLine(director) }
    messages[index] = { ...message, content: typeof message.content === "string" ? [{ type: "text", text: message.content }, tail] : [...(message.content ?? []), tail] }
    count++
  }
  return count
}
// ---------- carried message ----------
// A message admitted into a running WEAK turn ends that turn before it answered (the turn goes on as a strong one and
// models answer the newest message). The overtaking message is labelled with the text of the unanswered one
// (`metadata.gate.carry`) and every strong request shows it as a tail line of that message: request-only, a pure
// function of the stored label → the same bytes in every later request, the stored message is untouched.
export const carryLine = (text) => `[Auto: the message before this one got no answer yet (its quick-answer turn was cut short by this message). Answer BOTH in this reply, the earlier one first. The earlier message: «${String(text).slice(0, DEFAULTS.carryChars)}»]`
export const carryMessages = (messages) => {
  normLabels(messages)
  if (!Array.isArray(messages)) return 0
  let count = 0
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index], carry = message?.metadata?.gate?.carry
    if (message?.role !== "user" || typeof carry !== "string" || !carry) continue
    const tail = { type: "text", text: carryLine(carry) }
    messages[index] = { ...message, content: typeof message.content === "string" ? [{ type: "text", text: message.content }, tail] : [...(message.content ?? []), tail] }
    count++
  }
  return count
}
export const DEPTH_MARK_RULE = mark => `Rule 5, your line: \`${mark}\`. It ends every finished reply of yours, as the very last line — also when the user asks for a one-word or one-number answer (the line is not part of the answer). A \`[mark: …]\` line at the end of the human message gives a longer form of it (loop state): then copy that one instead.`
// Loop state for the orchestrator: the exact mark line rides at the end of the human message (request-only, never the
// system prompt). For an answered message it is the line of its reply (stored text → the same bytes in every later
// request); for the one being answered it is `live`, read from the loop files for this request. No loop → no line,
// until a reply of the dialogue carried a loop part: from then on the plain line is handed over as well.
export const markTail = (mark) => `[mark: the last line of your finished reply, exactly: \`${mark}\`]`
export const markTailMessages = (messages, live, part = null) => {
  normLabels(messages)
  if (!Array.isArray(messages)) return 0
  const labelled = index => messages[index]?.role === "user" && messages[index].metadata?.gate
  let count = 0, lastIndex = -1, wasInLoop = false
  for (let index = messages.length - 1; index >= 0; index--) if (labelled(index)) { lastIndex = index; break }
  for (let index = 0; index < messages.length; index++) {
    const gate = labelled(index)
    if (gate && gate.route !== HARNESS && typeof gate.mark === "string" && gate.mark !== markBase(gate.mark)) wasInLoop = true
    if (gate && typeof gate.mark === "string" && gate.route) knowMark(gate.mark)
    if (!gate || gate.route !== HARNESS || typeof gate.mark !== "string" || !MARK.test(gate.mark)) continue
    let mark = gate.mark, answered = false
    for (let next = index + 1; next < messages.length && !labelled(next); next++) {
      const message = messages[next], part = Array.isArray(message?.content) ? message.content.at(-1) : null
      if (message?.role !== "assistant" || part?.type !== "text") continue
      const written = writtenMark(part.text, gate.mark)
      if (written) { mark = written; answered = true }
    }
    // the live line wins as it is, also when its model name differs from the stored label (seen live: a label made
    // right after a server start says `fable`, the catalog name arrives later — the loop part must not go stale with it)
    if (index === lastIndex && !answered && typeof live === "string" && MARK.test(live)) mark = live
    // a plain line is handed over too once an earlier reply of this dialogue carried a loop part: without it the
    // model copies the old ending (seen live: the reply to `/loop clear` ended in `· In Loop · Paused`)
    const plain = mark === markBase(mark)
    // … and whenever the line carries the name of the work from the charter: that name reaches the orchestrator by no
    // other road on a provider that ignores the hook's `system` (seen live on `claude-agent`: the label said
    // `Глубина · Fable 5.2`, the reply was signed with the plain `Fable 5.2`)
    const named = typeof part === "string" && part !== "" && (mark === part || mark.startsWith(`${part} · `) || mark.includes(` · ${part} · `))
    if (plain && !wasInLoop && !named) continue
    if (!plain) wasInLoop = true
    const message = messages[index], tail = { type: "text", text: markTail(mark) }
    messages[index] = { ...message, content: typeof message.content === "string" ? [{ type: "text", text: message.content }, tail] : [...(message.content ?? []), tail] }
    count++
  }
  return count
}
// messages = the outgoing request (role user | assistant | tool | system; user messages carry stored `metadata`).
// Returns the number of replies marked. A reply = an assistant message ending in text whose next non-system message is
// a user message. Its mark = the label of the human message it answers; a human message with no label (gate off) → none.
export const markMessages = (messages) => {
  normLabels(messages)
  if (!Array.isArray(messages)) return 0
  let mark = null, count = 0
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (message?.role === "user") {
      const meta = message.metadata
      if (meta?.gate?.route) knowMark(meta.gate.mark)
      if (meta?.gate) mark = typeof meta.gate.mark === "string" && MARK.test(meta.gate.mark) ? meta.gate.mark : null
      else if (!meta?.source) mark = null // a human message the gate did not label; synthetic ones (subagent result) keep the turn's mark
      continue
    }
    if (message?.role !== "assistant" || !Array.isArray(message.content) || !message.content.length) continue
    let next = index + 1
    while (next < messages.length && messages[next]?.role === "system") next++
    if (messages[next]?.role !== "user") continue
    const at = message.content.length - 1, part = message.content[at]
    if (part?.type !== "text" || typeof part.text !== "string") continue
    // the loop part is the one the model was handed for THIS reply (it copied it); the stored one is from admission
    const text = mark ? withMark(part.text, writtenMark(part.text, mark) ?? mark) : stripMarks(part.text)
    if (text !== part.text) message.content = [...message.content.slice(0, at), { ...part, text }]
    if (mark) count++
  }
  return count
}

// ---------- context size ----------
// tokens of one stored assistant message = the size of the request that produced it
export const requestTokens = (tokens) => tokens ? (tokens.input ?? 0) + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0) + (tokens.output ?? 0) : 0
export const fitsResponse = ({ size = 0, window, share = DEFAULTS.weakWindowShare }) => !size || !window || size <= window * share

// ---------- classifier adapter: completer injected, model chain, one 2 s budget, verdict LRU ----------
// complete({ model, prompt, signal }) → Promise<string>. Never throws; resolves { verdict|null, fail?, ms, model, cached, calls, skipped }.
// models[0] = primary, the rest = fallbacks, then harness. A model is skipped when `paused(model)` says so (shared quota
// on pause) or it failed within `cooldownMs`; the next one is asked only after an ERROR of the previous one and only
// inside what is left of the single 2 s budget. Timeout or unparseable answer → harness, no second call.
export const makeAttention = ({ complete, models = DEFAULTS.models, timeoutMs = DEFAULTS.timeoutMs, lruSize = DEFAULTS.lruSize,
  cooldownMs = DEFAULTS.cooldownMs, paused = () => false, now = Date.now } = {}) => {
  const lru = new Map()
  const cool = new Map()
  const stats = { calls: 0, hits: 0, timeouts: 0, errors: 0, parse: 0, skipped: 0 }
  const usable = model => {
    if ((cool.get(model) ?? 0) > now()) return false
    try { return !paused(model) } catch { return true }
  }
  const classify = (prompt) => {
    const key = createHash("sha256").update(prompt).digest("hex")
    const hit = lru.get(key)
    if (hit) {
      lru.delete(key); lru.set(key, hit); stats.hits++
      return Promise.resolve({ verdict: hit.verdict, model: hit.model, ms: 0, cached: true, calls: 0, skipped: [] })
    }
    const chain = (typeof models === "function" ? models() : models).filter(Boolean) // function = read per call (Settings → Roles row)
    const queue = chain.filter(usable)
    const skipped = chain.filter(model => !queue.includes(model))
    stats.skipped += skipped.length
    if (!queue.length) return Promise.resolve({ verdict: null, fail: chain.length ? "paused" : "disabled", model: null, ms: 0, cached: false, calls: 0, skipped })
    const started = now()
    const controller = new AbortController()
    return new Promise(resolve => {
      let settled = false, calls = 0, current = null
      const finish = (verdict, fail) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try { controller.abort() } catch {}
        if (verdict) {
          lru.set(key, { verdict, model: current })
          if (lru.size > lruSize) lru.delete(lru.keys().next().value)
        } else if (fail === "timeout") stats.timeouts++
        else if (fail === "parse") stats.parse++
        else stats.errors++
        resolve({ verdict, ...(fail ? { fail } : {}), model: current, ms: now() - started, cached: false, calls, skipped })
      }
      const timer = setTimeout(() => finish(null, "timeout"), timeoutMs)
      timer.unref?.()
      const ask = (index, lastFail) => {
        if (settled) return
        if (index >= queue.length) return finish(null, lastFail)
        const model = current = queue[index]
        calls++; stats.calls++
        let call
        try { call = Promise.resolve(complete({ model, prompt, signal: controller.signal })) } catch (error) { call = Promise.reject(error) }
        call.then(text => {
          if (settled) return
          const verdict = parseVerdict(text)
          if (verdict) return finish(verdict)
          finish(null, "parse")
        }, () => {
          if (settled) return
          cool.set(model, now() + cooldownMs) // provider down / limit hit: do not pay its latency again for a while
          ask(index + 1, "error")
        })
      }
      ask(0)
    })
  }
  classify.stats = stats
  return classify
}

// ---------- replay helpers ----------
export const routeText = (text, verdict, { fail, prev, files, cfg, env } = {}) => {
  const f = features(text, { files, prev })
  const h = heuristic(f, { weakRead: cfg?.weakRead })
  const hard = hardRule(f, env)
  const decision = decide({ f, h, verdict, fail, hard, cfg })
  return { f, h, hard: hard ?? null, ...decision }
}

// Rules-only route (no model): the baseline number for the replay. Weak = the `trivial` rule; everything else strong.
export const routeHeuristic = (text, options = {}) => {
  const f = features(text, { files: options.files, prev: options.prev })
  const h = heuristic(f, { weakRead: options.cfg?.weakRead })
  const hard = hardRule(f, options.env)
  if (hard) return { f, h, hard, route: HARNESS, source: `rule:${hard}` }
  if (f.trivial) return { f, h, hard: null, ...decide({ f, h, cfg: options.cfg }) }
  return { f, h, hard: null, route: HARNESS, source: "rules" }
}

export const confusion = (rows) => {
  const routes = [RESPONSE, HARNESS]
  const matrix = Object.fromEntries(routes.map(want => [want, Object.fromEntries(routes.map(got => [got, 0]))]))
  let agree = 0, unsafe = 0, fileToResponse = 0, rwRows = 0, total = 0
  for (const row of rows) {
    if (!matrix[row.want] || matrix[row.want][row.got] === undefined) continue
    total++
    matrix[row.want][row.got]++
    if (row.want === row.got) agree++
    if (row.got === RESPONSE && row.want !== RESPONSE) unsafe++
    if (row.rw === 1) {
      rwRows++
      if (row.got === RESPONSE) fileToResponse++
    }
  }
  const recall = (route) => {
    const want = routes.reduce((sum, got) => sum + matrix[route][got], 0)
    return want ? matrix[route][route] / want : null
  }
  return { total, agree, agreement: total ? agree / total : null, matrix, unsafe, fileToWeak: fileToResponse, rwRows, recallWeak: recall(RESPONSE), recallHarness: recall(HARNESS) }
}
