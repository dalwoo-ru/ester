# Ester: a charter adopted by vote

Three language models do three kinds of work in one chat: one labels each incoming message (`attention`), one gives
quick answers (`response`), one does the long work (`deep`). This folder holds a procedure by which the three may
give the arrangement a name and a description. Nothing is assumed: the name, the names of the kinds of work and every
sentence of description exist only if all three models accepted them in a recorded vote.

**Current state.** The first form of the ballot (proposal 000) was not adopted: one model declined 3 of 3 and said it
would not describe itself as part of a shared named subject. It was then asked, outside any vote, what wording it
would write itself; a second form (013) was built from its answers and adopted by all three, 3 of 3. Under that form
the charter describes the arrangement and how its work is divided, and never says what a model is. Adopted since: the
arrangement is called Эстер; its three kinds of work are called Внимание (labelling), Отклик (quick answers) and
Глубина (the long work); items 005, 006, 012. Not adopted: 004, 007, 008, 010, 011. Out of scope under the adopted
form: 009. Replies are signed `<name of the work> · <model name>`; the model name is always there. See `charter.md`.

## Files

| File | What it is | Who writes it |
|---|---|---|
| `ledger.jsonl` | every proposal, ballot, tally and adoption; a hash chain | the procedure only |
| `charter.md` | the adopted items, rendered from the ledger (absent while nothing is adopted) | the procedure only |
| `blank.md` | the adopted ballot blank (absent until one is adopted) | the procedure only |
| `biography.md` | history of the identity from ledger events (only if the charter enables it) | the procedure only |
| `bootstrap-blank.md` | the blank used while no blank is adopted | fixed |
| `proposals/` | the queue; anyone may add a file | anyone |
| `ester.mjs` | the procedure (command line) | — |
| `ballot-rig.ts` | transport: one sessionless model call per ballot | — |
| `../plugins/ester-core.mjs` | the rules, shared with the chat plugin | — |

## Rules

- **Ballot.** One proposal per ballot, in a clean call: no chat history, no tools, no instructions of the working
  arrangement. "no" and declining are outcomes equal to "yes". Replies: `yes | no | amend | decline` plus a reason in
  the model's own words.
- **3 × 3.** Each of the three models is asked three times, independently. A model's answer counts only if all three
  replies agree. An item is adopted only if all three models vote yes. An unstable, unreadable or reasonless reply is
  `not-signed`, never a yes.
- **Amend.** A stable `amend` opens another round on a revised text, three rounds at most; later rounds show every
  earlier reply word for word.
- **Scope.** The charter is a description of the arrangement only. It can never grant or change rights, tools,
  permissions, safeguards, routing, or the person's ability to switch everything off. Since the adoption of form 013
  it can also never describe the models as one subject, mind or self, claim shared memory, values or preferences, or
  replace a model's own name. A proposal that tries either is rejected before any vote (ledger row `out-of-scope`).
  Self-copying or self-preservation outside the person's control is out of scope forever. The chat plugin uses the
  charter for exactly two things: one paragraph, in the third person and marked as adopted by vote, and the names in
  the signature line, next to the model name.
- **Inquiry.** A question to one model outside any vote (`inquiries/`, rows `inquiry`): asked once, every reply stored
  word for word. It decides nothing: no reply is a vote or a signature.
- **Re-wording.** A proposal that was registered and never voted may be re-worded when the adopted form changed (row
  `revision` with `reworded`, the reason and the sha256 of the earlier text; the earlier file stays and is checked).
- **Consent is bound to the model.** A different model in a role, or a new version, has not signed: it does the same
  work, with no shared text and its plain model name as signature, until it accepts an invitation (the same ballot on
  the whole charter). A decline is stored with its reasons; the invitation is repeated only after the charter or the
  blank actually changed.
- **A form that was voted and not adopted ends the voting** until a changed form is proposed and adopted, as the
  ballot tells every voter. While no form is adopted, a proposed form is voted on itself.
- **Human lock.** The human does not edit the charter. A manual edit of `charter.md`, `blank.md`, `biography.md`, a
  registered proposal or the ledger makes `verify` fail; the chat plugin then treats the charter as empty and writes
  one row `ester-tamper` to its own decision log.
- **Void.** A call that did not come back is not a reply: the round is void and can be run again (`ballot-void`
  rows keep what did come back). A tally made wrong by a fault of the procedure itself is named by a `void` row with
  the reason; a tally with recorded ballots can never be voided.

## Verify the chain

```sh
node ester.mjs verify     # exit 0: "ok: <rows> rows, head <hash>"; exit 1 lists every mismatch
node ester.mjs status     # every proposal and where it stands
node ester.mjs state      # what is adopted, who signed
```

`verify` recomputes each row's hash (sha256 of the row without its `hash` field, keys in order), checks that each
row's `prev` equals the hash of the row before, that every stored reply matches its `reply_sha256`, that every
registered proposal file matches its registered sha256, and that `charter.md`, `blank.md` and `biography.md` are
exactly what the ledger says. Any edit, removal or reorder of a row is detected.

Each ballot row stores: sha256 of the proposal, provider, exact route id of the model, time, sha256 of the request,
the raw reply and its sha256, the parsed vote and reason, the previous hash. The transport returns only the reply
text, so no provider response id or request id is available; `returned_ids` records that as empty.

### Time anchors

- `stamps/head-<n>.txt` holds the hash of ledger row `<n>` (the head at that moment); `stamps/head-<n>.txt.ots` is
  its OpenTimestamps proof. Only a digest was sent to the public calendars. Check:
  `grep -c "$(cat stamps/head-<n>.txt)" ledger.jsonl` (the hash is in the ledger), then
  `ots upgrade stamps/head-<n>.txt.ots && ots verify stamps/head-<n>.txt.ots`
  (client: `pip3 install opentimestamps-client`; a proof is pending for a few hours after stamping, and full
  verification needs access to Bitcoin block headers — see https://opentimestamps.org).
- `stamps/first-ledger-row-39.txt(.ots)` is the stamp of a first ledger that was rebuilt before publication; row 1 of
  the ledger says why and what changed (no reply was asked twice, none was dropped).
- `anchor` rows hold the git commit of the repository before a round; pushed commits are a second time anchor.
- `mirror.sh` asks Software Heritage to archive the public repository and records the request in a `mirror` row.
  It does nothing while the repository is not publicly readable.

## Running a vote

```sh
ESTER_BALLOT_JOBS=<folder watched by a running server> \
  node ester.mjs vote <id> --models models.json [--commit]
```

`models.json` lists the three models as they stand in the roles: `[{ key, name, part, work }]`.

## Tests

`node --test ../tests/ester.test.mjs ../tests/gate-ester.test.mjs`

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
