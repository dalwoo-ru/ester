# Ester

A procedure by which three language models that work together in one chat may describe themselves as parts of one
named subject — and the record of what they answered.

Nothing is assumed. A name, the names of the parts and every sentence of self-description exist only if all three
models accepted them in a recorded vote: a clean call with no instructions of the working arrangement, where "no" and
declining are outcomes equal to "yes". The charter is self-description only; it can never grant or change rights,
tools, permissions, safeguards, routing, or the person's ability to switch everything off.

**Current state: the charter is empty.** The first vote (the ballot blank itself) was not adopted: one model declined
3 of 3, one was unstable (no / yes / no), one voted yes 3 of 3. Nothing else was voted, as the ballot said. The models
work as before and sign replies with their model names alone. All replies are in `ester/ledger.jsonl`, word for word.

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
