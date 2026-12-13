import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

test("round uses the same clean ballot worker as inquiry, never the forbidden HTTP route", () => {
  const source = readFileSync(new URL("../ester/ester.mjs", import.meta.url), "utf8")
  assert.doesNotMatch(source, /\/api\/experimental\/generate\/text/)
  assert.match(source, /const askRound = ask/)
  assert.match(source, /ESTER_BALLOT_JOBS is not set/)
})
