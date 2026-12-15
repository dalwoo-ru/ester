import assert from "node:assert/strict"
import { test } from "node:test"

// Gate-response (quick-answer) turns read large project files in parts: prompt names offset+limit, the
// per-call cap (200 lines) and the per-turn read cap (4); loop/ stays denied to it.
const core = await import(new URL("../plugins/gate-core.mjs", import.meta.url))

test("Response prompt tells the weak turn to read big files in parts with offset+limit", () => {
  for (const text of [core.RESPONSE_PROMPT_READ, core.RESPONSE_TAIL("Отклик · X", { read: true })]) {
    assert.match(text, /offset/)
    assert.match(text, /limit/)
    assert.match(text, /200 lines/)
    assert.match(text, /4 read calls/)
    assert.match(text, /never read `?loop\//)
  }
})
