#!/bin/sh
# Ask Software Heritage ("save code now") to archive the public repository that holds this ledger, and record the
# request in the ledger (row `mirror`). Safe to run again: it does nothing while the repository is not publicly
# readable, and nothing when a request for this origin is already recorded and not failed.
#   sh mirror.sh [https://github.com/<owner>/<repo>]      default: the public repository of this ledger
# Only the repository URL is sent. No account, no token.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
url=${1:-https://github.com/dalwoo-ru/ester}
url=$(printf '%s' "$url" | sed -e 's#^git@github.com:#https://github.com/#' -e 's#\.git$##')
[ -n "$url" ] || { echo "no repository URL: pass it as the first argument"; exit 2; }
code=$(curl -s -o /dev/null -w '%{http_code}' -L --max-time 20 "$url")
if [ "$code" != 200 ]; then echo "not public yet: anonymous GET $url → HTTP $code. Nothing sent."; exit 3; fi
api="https://archive.softwareheritage.org/api/1/origin/save/git/url/$url/"
# MIRROR_AGAIN=1: a new save request after new commits were pushed (the archive visits the repository once per request)
if [ "${MIRROR_AGAIN:-0}" != 1 ] && grep -q '"type":"mirror"' "$here/ledger.jsonl" 2>/dev/null; then
  status=$(curl -s --max-time 30 -H 'Accept: application/json' "$api" | python3 -c 'import json,sys
try: rows = json.load(sys.stdin)
except Exception: rows = []
rows = rows if isinstance(rows, list) else []
print(rows[0].get("save_task_status", "") if rows else "")')
  case "$status" in failed|"") echo "earlier request: status '${status:-unknown}', asking again" ;; *) echo "already requested: save task status '$status'. Nothing sent."; exit 0 ;; esac
fi
reply=$(curl -s --max-time 60 -X POST -H 'Accept: application/json' "$api")
note=$(printf '%s' "$reply" | python3 -c 'import json,sys
try: r = json.load(sys.stdin)
except Exception: r = {}
keys = ("id", "request_url", "origin_url", "save_request_date", "save_request_status", "save_task_status", "snapshot_swhid")
print(json.dumps({"archive": "Software Heritage", **{k: r.get(k) for k in keys}, **({} if r.get("id") else {"error": str(r)[:300]})}))')
node "$here/ester.mjs" note mirror "$note"
echo "$note"
