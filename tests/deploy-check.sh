#!/bin/sh
# Deploy verification (hard-rules #6): this snapshot == the author's live copy. Public layout: no harness/ prefix.
set -eu
cd "$(dirname "$0")/.."
diff -qr -x orchestrator.md agents "$HOME/.config/opencode/agents"
for f in roles.ts model-probe.ts ctx-gate.ts gate-core.mjs gate.ts ester-core.mjs; do cmp -s plugins/$f "$HOME/.config/opencode/plugins/$f"; done
for f in loop.py watchdog.py SKILL.md; do cmp -s skills/loop/$f "$HOME/.config/opencode/skills/loop/$f"; done
for f in ester/ester.mjs ester/ballot-rig.ts ester/TRANSPORT.md; do cmp -s "$f" "$HOME/.config/opencode/$f"; done
echo "Deployed agents and plugins match"
