#!/bin/sh
# Unit tests only (hard-rules #6); live-copy equality is tests/deploy-check.sh. Public layout: no harness/ prefix.
set -eu
cd "$(dirname "$0")/.."
for f in plugins/roles.ts plugins/model-probe.ts plugins/gate.ts plugins/ctx-gate.ts; do
  node --experimental-vm-modules -e '
const source = require("node:fs").readFileSync(process.argv[1], "utf8")
new (require("node:vm").SourceTextModule)(require("node:module").stripTypeScriptTypes(source))
' "$f"
done
node tools/check-invitation.mjs >/dev/null
node --test tests/*.test.mjs
python3 -m unittest discover -s skills/loop/tests -q
