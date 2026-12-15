#!/bin/sh
# Variant check (r25-gatekeeper): same steps as harness/tests/check.sh, run against THIS copy of the harness.
# The runner tests and the deployed-config comparison run from the repo root; a variant is not deployed, so the
# comparison is skipped until gate.ts exists in the global config (rollout step).
set -eu
here="$(cd "$(dirname "$0")/.." && pwd)"
cd "$here"
for file in plugins/roles.ts plugins/model-probe.ts plugins/gate.ts; do
  FILE="$file" node --experimental-vm-modules -e '
const source = require("node:fs").readFileSync(process.env.FILE, "utf8")
new (require("node:vm").SourceTextModule)(require("node:module").stripTypeScriptTypes(source))
'
done
node --check plugins/gate-core.mjs
node --check tools/gate-replay.mjs
node tools/check-invitation.mjs >/dev/null
node --test tests/ester-ledger.test.mjs tests/roles.test.mjs tests/model-probe.test.mjs tests/ctx-gate.test.mjs tests/qmark.test.mjs tests/slim.test.mjs tests/brief.test.mjs \
  tests/contradiction.test.mjs tests/gate-core.test.mjs tests/gate-shadow.test.mjs tests/gate-direct.test.mjs tests/gate-self.test.mjs \
  tests/gate-strong.test.mjs tests/gate-replay.test.mjs tests/gate-default-agent.test.mjs tests/gate-mark.test.mjs tests/gate-stability.test.mjs tests/gate-decisions.test.mjs tests/gate-loop.test.mjs tests/gate-ester.test.mjs tests/ester.test.mjs
python3 -m unittest discover -s skills/loop/tests -q
repo="$(cd "$here/../../.." && pwd)"
if [ -d "$repo/runner/tests" ]; then (cd "$repo" && python3 -m unittest discover -s runner/tests -q); fi
if [ -f "$HOME/.config/opencode/plugins/gate.ts" ]; then
  # the live folder keeps the earlier primary `orchestrator.md` (default_agent there still names it): not a difference
  diff -qr -x orchestrator.md agents "$HOME/.config/opencode/agents"
  # Release files must match the variant exactly (20 s release + transport + live delegation guards, 2026-12-13):
  for file in roles.ts ctx-gate.ts; do cmp -s "plugins/$file" "$HOME/.config/opencode/plugins/$file"; done
  for file in ester/ester.mjs ester/ballot-rig.ts ester/TRANSPORT.md; do cmp -s "$file" "$HOME/.config/opencode/$file"; done
  # KNOWN DIFFS (encoded 2026-12-13, not failures): these live plugins are ahead of this variant and must
  # never be overwritten by it until a reviewed backport/union merge lands:
  #   model-probe.ts  live ahead: transport-failure verdicts (netError) + short re-ask, no 4 h pause
  #   gate.ts         live ahead: new Roles rows (attention/response/depth), softroute busy classify,
  #                   nov-default-direct hop flag + escalate `why` (2026-12-13 nov amendments)
  #   gate-core.mjs   live ahead: softroute retry/liveness, nov-default-direct branch, NOV_WITHDRAW
  #                   withdrawal metric (trailing 7d, min 20, >30% hops / >10% complaints) and the
  #                   mandatory-hand-over weak-turn prompts
  #   ester-core.mjs  diverged both ways: live has the new PART_ROLE row names; the variant has
  #                   pickAmendText + batched ledger writes the procedure tests use — union merge pending
  for file in model-probe.ts gate.ts gate-core.mjs ester-core.mjs; do
    if cmp -s "plugins/$file" "$HOME/.config/opencode/plugins/$file"; then echo "known-diff-resolved: plugins/$file now matches the variant"; else echo "KNOWN-DIFF (live ahead, backport pending): plugins/$file"; fi
  done
  echo "Deployed agents and release plugins match the variant (known live-ahead diffs listed above)"
else
  echo "Variant not deployed: deployed-config comparison skipped"
fi
