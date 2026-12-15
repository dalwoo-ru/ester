import { Plugin } from "@opencode/plugin"
import { Database } from "bun:sqlite"
import { spawn } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// Model availability probe. Six times a day (00:00, 04:00, 08:00, 12:00, 16:00, 20:00 UTC) every model of the roles pool gets one "."
// through the tool-less `probe` agent. Result goes to the pause table the roles plugin already reads:
//   answered → its pause is lifted;  refused → paused until the next check;  no verdict (timeout) → left as is.
// So the builder list is always walked in priority order over the models known to work. A model that fails in live work is
// paused by roles.ts until the next check as well, and this probe is what brings it back.
// Off: OPENCODE_ROLES_PROBE=0, any runner measurement (it sets OPENCODE_ROLES_TIER_PIN), isolated XDG_STATE_HOME (unless OPENCODE_ROLES_PROBE=1).

export const SLOT_HOURS = 4
const SLOT_MS = SLOT_HOURS * 3_600_000
// Epoch-aligned slots = 00/04/08/12/16/20 UTC in every time zone, DST-proof.
export const slotStart = (now: number) => Math.floor(now / SLOT_MS) * SLOT_MS
export const nextSlot = (now: number) => slotStart(now) + SLOT_MS

type Route = { id: string; quota: string }
// Pool = every route of roles.ts MODEL_TABLE, in its priority order.
export const pool = (rolesSource: string): Route[] => {
  const match = /const MODEL_TABLE = ([\s\S]*?)\n\/\/ MODEL_TABLE_END/.exec(rolesSource)
  if (!match) return []
  const table = JSON.parse(match[1]) as { models: { id: string; routes: { id: string; quotaGroup?: string }[] }[] }
  const routes = new Map<string, Route>()
  for (const model of table.models) for (const route of model.routes) {
    const group = route.quotaGroup
    if (!routes.has(route.id)) routes.set(route.id, { id: route.id, quota: !group || group === "self" ? route.id : `quota:${group}` })
  }
  return [...routes.values()]
}
export const requirePool = (routes: readonly Route[]) => {
  if (!routes.length) throw new Error("model probe pool is empty")
  return routes
}

export type Verdict = "ok" | "fail" | "unknown"
// A transport failure says nothing about the model's quota: dead DNS, refused/reset
// connections, socket hangups, TLS/timeout, a proxy 5xx. Seen live (2026-12-13 16:00
// slot): `getaddrinfo ENOTFOUND` paused 3 healthy models till 20:00 as if limited.
// Such output is `unknown` (left as is, no long pause) and re-asked below, not `fail`.
// hard-rules #18: anchored transport templates/status codes, not bare substrings —
// the word "timeout" or "TLS" inside a model's own prose is not a network failure,
// while request/error-anchored timeouts and 5xx statuses are.
export const NET_ERROR = /getaddrinfo|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE|socket hang up|network connection|Can't reach|fetch failed|connection reset|Bad Gateway|Service Unavailable|Gateway Timeout|Internal Server Error[^\n]{0,40}\b(?:request|response|status|HTTP|5\d\d)|\b(?:error|request|connection|fetch|gateway|HTTP)[^\n]{0,60}\b(?:timed?\s?out|TLS handshake|certificate (?:error|expired|verify))|\b5(?:00|02|03|04)\b[^\n]{0,30}\b(?:error|unavailable|gateway|timeout|bad gateway|service)/i
export const netError = (text: string) => NET_ERROR.test(String(text ?? ""))
// Pure verdict of one finished probe call (the `close` handler uses it; tests too).
export const classify = (code: number | null, text: string): Verdict => {
  if (code === 0 && !/\bError:/.test(text)) return "ok"
  if (/sign-in has expired|was revoked|connect again/i.test(text)) return "unknown"
  if (netError(text)) return "unknown"
  return "fail"
}
// What to write into the pause table for one finished round.
export const decide = (routes: readonly Route[], verdicts: ReadonlyMap<string, Verdict>, now: number) => {
  const until = nextSlot(now)
  const pause: [string, number][] = []
  const clear = new Set<string>()
  for (const route of routes) {
    const verdict = verdicts.get(route.id) ?? "unknown"
    if (verdict === "fail") pause.push([route.id, until])
    if (verdict === "ok") {
      clear.add(route.id)
      // A group pause (subscription limit, expired sign-in) is over once any model of the group answers;
      // members that still refuse are paused one by one above.
      if (route.quota !== route.id) clear.add(route.quota)
    }
  }
  return { pause, clear: [...clear] }
}

export const enabled = (env: Record<string, string | undefined> = process.env) => {
  if (env.OPENCODE_ROLES_PROBE === "0" || env.OPENCODE_ROLES_TIER_PIN) return false
  return !env.XDG_STATE_HOME || env.OPENCODE_ROLES_PROBE === "1"
}

const TIMEOUT = 90_000
const STALE = 15 * 60_000
const PARALLEL = 3
// Transport-failure re-ask: short backoff (60 s) and at most 2 more attempts, so a
// dead-network slot costs ≤1-2 min past the round, never a 4 h pause.
const NET_RETRY_MS = 60_000
const NET_RETRY_ATTEMPTS = 2

const binary = () => {
  const home = homedir()
  return [process.env.OPENCODE_BIN, join(home, ".local/bin/opencode"), join(home, ".opencode/bin/opencode"),
    "/opt/homebrew/bin/opencode", "/usr/local/bin/opencode"].find(path => path && existsSync(path)) ?? "opencode"
}

const ask = (route: string, cwd: string) => new Promise<{ verdict: Verdict; detail: string }>(done => {
  let text = ""
  let settled = false
  const finish = (verdict: Verdict, detail: string) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    done({ verdict, detail: detail.replace(/\u001b\[[0-9;]*m/g, "").replace(/\s+/g, " ").trim().slice(-300) })
  }
  const child = spawn(binary(), ["run", "--standalone", "--archived", "--agent", "probe", "--model", route, "."], {
    cwd, env: { ...process.env, OPENCODE_ROLES_PROBE: "0" }, stdio: ["ignore", "pipe", "pipe"],
  })
  const timer = setTimeout(() => { child.kill("SIGKILL"); finish("unknown", "timeout") }, TIMEOUT)
  child.stdout?.on("data", chunk => { text = (text + chunk).slice(-2000) })
  child.stderr?.on("data", chunk => { text = (text + chunk).slice(-2000) })
  // Could not even start opencode = says nothing about the model.
  child.on("error", error => finish("unknown", String(error)))
  child.on("close", code => finish(classify(code, text), text))
})

export default Plugin.define({
  id: "model-probe",
  async setup() {
    if (!enabled()) return
    const directory = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode", "roles")
    mkdirSync(join(directory, "probe"), { recursive: true, mode: 0o700 })
    const db = new Database(join(directory, "models.sqlite"))
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS cooldown (model TEXT PRIMARY KEY, until INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS probe_slot (slot INTEGER PRIMARY KEY, started INTEGER NOT NULL, finished INTEGER);
      CREATE TABLE IF NOT EXISTS probe_result (model TEXT PRIMARY KEY, ok INTEGER, checked INTEGER NOT NULL, detail TEXT);
    `)
    // One process per slot does the round; a round abandoned by a process that exited is taken over after STALE.
    const claim = (slot: number, now: number) =>
      db.query("INSERT OR IGNORE INTO probe_slot (slot, started) VALUES (?, ?)").run(slot, now).changes === 1 ||
      db.query("UPDATE probe_slot SET started = ? WHERE slot = ? AND finished IS NULL AND started < ?").run(now, slot, now - STALE).changes === 1
    const round = async () => {
      const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "roles.ts"), "utf8")
      const routes = requirePool(pool(source))
      const verdicts = new Map<string, Verdict>()
      const details = new Map<string, string>()
      // The gate decision log shares the state dir; a transport failure leaves one
      // `net-error` row per attempt there (never a pause). Best effort: the round
      // must not fail on the ledger.
      const ledgerNetError = (model: string, attempt: number, detail: string) => {
        try {
          appendFileSync(join(directory, "..", "gate", "decisions.jsonl"),
            JSON.stringify({ ts: Date.now(), at: "net-error", model, attempt, detail: detail.slice(-300) }) + "\n")
        } catch {}
      }
      const probeOne = async (route: Route) => {
        const { verdict, detail } = await ask(route.id, join(directory, "probe"))
        verdicts.set(route.id, verdict)
        details.set(route.id, detail)
        db.query(`INSERT INTO probe_result VALUES (?, ?, ?, ?) ON CONFLICT(model) DO UPDATE SET
          ok = excluded.ok, checked = excluded.checked, detail = excluded.detail`)
          .run(route.id, verdict === "unknown" ? null : Number(verdict === "ok"), Date.now(), detail)
      }
      const queue = [...routes]
      await Promise.all(Array.from({ length: PARALLEL }, async () => {
        for (let route = queue.shift(); route; route = queue.shift()) await probeOne(route)
      }))
      // Transport failure is not a verdict on the model: no long pause. Re-ask those
      // models soon (60 s backoff, at most 2 more attempts ≈ ≤1-2 min past the round),
      // then leave them as they were until the next slot.
      for (let attempt = 1; attempt <= NET_RETRY_ATTEMPTS; attempt++) {
        const pending = routes.filter(route => verdicts.get(route.id) === "unknown" && netError(details.get(route.id) ?? ""))
        if (!pending.length) break
        for (const route of pending) ledgerNetError(route.id, attempt, details.get(route.id) ?? "")
        await new Promise(done => setTimeout(done, NET_RETRY_MS))
        const retryQueue = [...pending]
        await Promise.all(Array.from({ length: PARALLEL }, async () => {
          for (let route = retryQueue.shift(); route; route = retryQueue.shift()) await probeOne(route)
        }))
      }
      const { pause, clear } = decide(routes, verdicts, Date.now())
      for (const key of clear) db.query("DELETE FROM cooldown WHERE model = ?").run(key)
      for (const [model, until] of pause)
        db.query("INSERT INTO cooldown VALUES (?, ?) ON CONFLICT(model) DO UPDATE SET until = excluded.until").run(model, until)
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    let retry = 0
    const schedule = (ms: number) => {
      if (stopped) return
      timer = setTimeout(tick, ms)
      ;(timer as { unref?: () => void }).unref?.()
    }
    const tick = async () => {
      const now = Date.now()
      const slot = slotStart(now)
      try {
        const done = db.query("SELECT finished FROM probe_slot WHERE slot = ?").get(slot) as { finished: number | null } | null
        if (done?.finished) return schedule(nextSlot(now) - now + 5_000 + Math.random() * 20_000)
        if (!claim(slot, now)) return schedule(STALE + 60_000) // someone else is on it; look again if they vanish
        await round()
        db.query("UPDATE probe_slot SET finished = ? WHERE slot = ?").run(Date.now(), slot)
        db.query("DELETE FROM probe_slot WHERE slot < ?").run(slot - 7 * 86_400_000)
      } catch (error) {
        try {
          appendFileSync(join(homedir(), ".config", "opencode", "roles.log"),
            `${new Date().toISOString()} model-probe tick failed: ${String(error)}\n`)
        } catch {}
        retry = Math.min(retry + 1, 4)
        schedule(Math.min(60_000, 2_000 * 2 ** (retry - 1)))
        return
      }
      retry = 0
      schedule(nextSlot(Date.now()) - Date.now() + 5_000 + Math.random() * 20_000)
    }
    // Catch-up at start (nothing was running at the boundary), a few seconds in so startup is not slowed.
    schedule(8_000)
    return () => {
      stopped = true
      clearTimeout(timer)
      try { db.close() } catch {}
    }
  },
})
