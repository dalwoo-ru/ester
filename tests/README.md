# Role boundary checks

On macOS, after syncing agent + plugin with the global config, run
`sh harness/tests/check.sh`. Tests use temp files, a local Git repo and
fake auth data; no model calls.

| Finding | How it is checked | Limit |
| --- | --- | --- |
| Secret `.env` and heredoc | Alias denied on `read`; real shell doesn't open a computed name, doesn't read the alias via `grep`/`cat`, can't rename or hardlink. Heredoc and template file allowed. | Native `read` checks the path, not the descriptor: a concurrent swap after the hook is still possible. Shell sandbox doesn't filter env vars and doesn't isolate third-party plugins. |
| Runner auth data | Real SIGKILL with a fake export; next `run_once` removes the orphan without touching the active lease. Removal failures are visible; auth error contents don't reach the result. | Between SIGKILL and next run the data stays in the private dir; old `oc-harness-data-*` aren't removed automatically. |
| Last request | OpenCode mock checks text starting with `<`, a service message without admission mark, and file pass-through into child request admission. | No live E2E; after restart there is no snapshot, only message parts available via `context` API are used. |

In `roles.ts` native `grep`, Code Mode and context-mode are hidden for the
builder: its file access isn't wrapped in a sandbox. Search goes via shell. In
the macOS runner the `.env` policy is applied by the outer profile. Builder
models = one flat priority list (`MODEL_TABLE.models`, top first); the test
checks the list, the single `builder` agent and the pick rule. Global `opencode.json` was not changed. Worth checking by
eye: one live run with an attachment in a child request, and the cost of a
regular builder task vs the baseline measurement.
