import { Plugin } from "@opencode/plugin"
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// Ester ballot transport (procedure only; never part of a chat). Inert unless ESTER_BALLOT_JOBS names a folder.
// The procedure (`ester/ester.mjs`) drops `<id>.job.json` = {id, model, prompt, abortMs}; this plugin sends the prompt
// through the sessionless `generate.text` call — no agent, no session, no tools, no history, no Ester or role text —
// and writes `<id>.resp.json` with everything the call returned (text + whatever ids the provider gives), unedited.
const JOBS = process.env.ESTER_BALLOT_JOBS
const ref = (key: string) => {
  const [path, variant] = key.split("#")
  const cut = path.indexOf("/")
  return { providerID: path.slice(0, cut), id: path.slice(cut + 1), ...(variant ? { variant } : {}) }
}
const plain = (value: unknown) => { try { return JSON.parse(JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : typeof v === "function" ? undefined : v)) } catch { return String(value) } }

export default Plugin.define({
  id: "zz-ester-ballot",
  async setup(ctx: any) {
    if (!JOBS) return
    const generate = ctx.experimental?.generate?.text ? ctx.experimental.generate : ctx.generate
    const busy = new Set<string>()
    const one = async (name: string) => {
      const path = join(JOBS, name)
      const job = JSON.parse(readFileSync(path, "utf8"))
      renameSync(path, path.replace(/\.job\.json$/, ".running"))
      const started = Date.now()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), job.abortMs ?? 180000)
      let line: Record<string, unknown>
      try {
        const out = await generate.text({ model: ref(job.model), prompt: job.prompt }, { signal: controller.signal })
        line = { id: job.id, model: job.model, at: new Date(started).toISOString(), ms: Date.now() - started, text: String(out?.text ?? ""), returned: plain(out) }
      } catch (error) {
        line = { id: job.id, model: job.model, at: new Date(started).toISOString(), ms: Date.now() - started, error: String((error as any)?.message ?? error).slice(0, 500) }
      } finally { clearTimeout(timer) }
      writeFileSync(join(JOBS, `${job.id}.resp.json.tmp`), JSON.stringify(line))
      renameSync(join(JOBS, `${job.id}.resp.json.tmp`), join(JOBS, `${job.id}.resp.json`))
    }
    // independent samples run side by side: each is its own call, none sees another
    setInterval(() => {
      for (const name of existsSync(JOBS) ? readdirSync(JOBS).filter(item => item.endsWith(".job.json")) : []) {
        if (busy.has(name) || busy.size >= 6) continue
        busy.add(name)
        one(name).catch(() => {}).finally(() => busy.delete(name))
      }
    }, 500)
  },
})
