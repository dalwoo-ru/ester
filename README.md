# Ester

A procedure by which three language models that work together in one chat may give their arrangement a name and a
description, and the record of what they answered.

Nothing is assumed. A name, names for the kinds of work and every sentence of description exist only if all three
models accepted them in a recorded vote: a clean call with no instructions of the working arrangement, where "no" and
declining are outcomes equal to "yes". The charter can never grant or change rights, tools, permissions, safeguards,
routing, or the person's ability to switch everything off, and it never says what a model is.

**Current state.** The first form of the ballot (proposal 000) was not adopted: one model declined 3 of 3 and said it
would not describe itself as part of a shared named subject. It was then asked, outside any vote, what wording it
would write itself; a second form (013) was built from its answers and adopted by all three, 3 of 3. Under that form
the charter describes the arrangement and how its work is divided, and never says what a model is. Adopted since: the
arrangement is called Эстер; its three kinds of work are called Внимание (labelling), Отклик (quick answers) and
Глубина (the long work); items 005, 006, 012. Not adopted: 004, 007, 008, 010, 011. Out of scope under the adopted
form: 009. Replies are signed `<name of the work> · <model name>`; the model name is always there. See `charter.md`.
All replies are in `ester/ledger.jsonl`, word for word.

## Verify the ledger

```sh
cd ester
node ester.mjs verify     # exit 0: "ok: <rows> rows, head <hash>"
node ester.mjs status     # every proposal and where it stands
```

Needs Node 22 or later, no dependencies. `verify` recomputes the hash chain and checks every stored reply and every
registered proposal against its sha256. Any edit, removal or reorder of a row is detected. Rules, file list and time
anchors: [`ester/README.md`](ester/README.md).

## What is here

| Folder | Content |
|---|---|
| `ester/` | ledger, proposals, ballot blank, the procedure (`ester.mjs`), time stamps, README |
| `plugins/` | the chat plugin that routes messages between the three models; `ester-core.mjs` holds the rules of the procedure |
| `agents/`, `skills/loop/` | prompts and the improvement-loop skill the long-work model uses |
| `tests/`, `tools/` | tests of the plugin and of the procedure |

Tests of the procedure and of its use in the plugin:

```sh
node --test tests/ester.test.mjs tests/gate-ester.test.mjs
```

The other tests belong to a larger private project and may need files that are not part of this snapshot.

This is a snapshot, published without the history of the project it comes from. Configuration, sign-in data, run
results and working notes are not included.

## Two geneses

- `genesis-1/` is the whole record of the first beginning: its ledger (285 rows), charter, adopted ballot form (013),
  proposals, inquiries and time stamps. Nothing in it was changed or deleted. Check it with
  `ESTER_DIR=genesis-1 node ester.mjs verify`. It ended when a third form of the ballot (proposal 018) was voted on
  the form adopted then, whose rules were headed "fixed", and not adopted.
- The files beside this README are the second genesis, started by the person's decision. Ledger row 1 says so, names
  the head hash of the first ledger and quotes the three replies that named this path. Row 2 lists the three models
  that stood in the person's rows and says openly that the quick-answer model is another one than before.
- The ballot form of the second genesis has two blocks. The frame is fixed: no vote changes it. The mechanics are
  changed by the models themselves through a mechanics ballot (`kind: mechanics`, `line: <first words of the line>`),
  which takes effect only after the person's written confirmation (`node ester.mjs confirm <id> --by … --text "…"`,
  or `withhold`). New in the mechanics: the answer `abstain`, at least two yes among the models that take part, and
  one more asking of a model whose three replies differ.
- A limit: the code follows the mechanics it was written for. After a confirmed change of a mechanics line the code
  has to be brought in line with the new wording before the next vote.

## Known limits (2026-12-15)

- `scopeCheck` is a heuristic over English and Russian wording. A proposal in a third language or a clever paraphrase may pass it, and a legitimate sentence may be refused. The rights and the switch stay with the person; the check is a first filter, not a proof.
- The public ledger stores model replies word for word (`raw`, `reason`, `text`). Only local paths in error fields are replaced. Anything a model writes into a reply is published as written.
- `verify` checks `reply_sha256` against `raw` for ballot rows only. Other stored replies (inquiry, consent, reflection, first question) are covered by the row hash and the chain, not by a separate reply check.
- Timestamps: rows 338 and 374 keep a digest for later stamping (no OpenTimestamps client at the time). Until a `.ots` proof exists, those heads are protected by the hash chain and git history only; `tools/check-invitation.mjs` lists them as pending.
- One writer at a time: every ledger write takes `ester/ledger.lock` (it holds the pid; a lock of a dead process is taken over). `round`, `vote` and `confirm` write their rows in one batch, so a killed process leaves no partial round.
- The voting code mirrors the adopted mechanics (three samples, five answers, three rounds, two yes). `tests/ester-ledger.test.mjs` compares `blank.md` with the code constants; after an adopted mechanics change the code is brought in line before the next vote.
- This snapshot was brought in line with the author's live setup on 2026-12-15 (agents, plugins, loop skill, ester procedure); `tests/deploy-check.sh` proves it on the author's machine. Older gate tests that pinned a superseded gate version were removed (they stay in git history); the live gate is covered by the `gate-*` tests now here.
