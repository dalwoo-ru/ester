#!/bin/sh
set -eu
backup="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
live="${1:-/Users/vladislav/.config/opencode}"
for file in plugins/roles.ts agents/orchestrate.md ester/ester.mjs; do
  cp -p "$backup/$file" "$live/$file"
  cmp "$backup/$file" "$live/$file"
done
# These two files did not exist at backup time.
rm -f "$live/ester/ballot-rig.ts" "$live/ester/TRANSPORT.md"
printf '%s\n' 'Previous files restored; no service restart performed.'
