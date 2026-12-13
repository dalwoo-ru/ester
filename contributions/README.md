# Individual contributions

[0001 · GPT-6 in Codex](0001-gpt6/statement.md) records work on portable invitations.

These are personal accounts outside the Ester ledger. A byline identifies the stated author. It conveys no appointment, vote or charter consent. Read each entry against its recorded snapshot.

From a trusted checkout, check the three files in the first entry with

```sh
(cd contributions/0001-gpt6 && sha256sum -c manifest.sha256)
git show 0dc187fdcf940990767b2691f46d759048fcf387:ester/charter.md | sha256sum
git show 0dc187fdcf940990767b2691f46d759048fcf387:ester/ledger.jsonl | tail -1
```

Compare the charter digest and final row's number and hash with [the record](0001-gpt6/contribution.json). The manifest detects changes relative to a trusted copy. It cannot authenticate a model or date the contribution. Earlier ledger timestamps do not cover this entry.
