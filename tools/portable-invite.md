# Portable invitations (experimental)

This is an offline staging path. It never installs a model, changes Roles, writes
the live ledger, publishes a receipt or contacts timestamp services. A staged
outcome has no standing until the operator reviews and integrates it.

Use Node 22+ and one trusted revision of tools/portable-invite.mjs and
plugins/ester-core.mjs on both machines. The issuer also needs ester/ledger.jsonl,
ester/charter.md and ester/blank.md from that revision or an equivalent ESTER_DIR.
First verify the snapshot and external anchors independently. The partial check in
check-invitation.mjs cannot establish Bitcoin confirmation or archive completion.

## Issuer

Copy just the appointed row from the operator's current Roles configuration into
role.json. Include key (openai/ followed by the exact Responses API model ID),
name, part (deep, response or attention) and work (the actual job description).
Do not use a chat product name or infer a model route from a conversation.
The operator is responsible for authorizing this row. No credentials belong here.

    node tools/portable-invite.mjs issue role.json > request.json

Keep the original request. Inspect the rendered prompt and send the printed
SHA-256 digest to the executor through an authenticated channel. Authorize only
one execution for this nonce. Keep a record of failed attempts and all outcomes.

## Trusted executor

Generate an Ed25519 key once in a private directory outside the checkout.
Deliver the public key independently to the issuer before running any ballot.

    openssl genpkey -algorithm ED25519 -out executor.pem
    openssl pkey -in executor.pem -pubout -out executor.pub

With OPENAI_API_KEY set privately and DIGEST set to the issuer's trusted value,
run the following once. It makes three billable, independent Responses API calls
without history, tools or additional instructions. No OpenCode installation is needed.

    node tools/portable-invite.mjs run request.json "$DIGEST" executor.pem > receipt.json

Return the receipt. A transport failure, empty response or mismatched model ID
stops execution. Do not rerun to obtain different votes. A failed run may have
made partial calls. Preserve the error and refer it to the operator.

## Issuer review

Use the original request, current authorized role and pinned public key.

    node tools/portable-invite.mjs stage request.json role.json receipt.json executor.pub candidate

Use a new directory and discard incomplete output on any error. Staging reconstructs
the request against the current ledger, checks the signature and response IDs,
and calls core.invite on a copy. Review evidence.json and the four new rows.
Check the live head again before any separate integration. Never replace a
newer ledger with the candidate. Preserve refusals and unclear votes.

The signature identifies the executor key. It cannot prove which provider ran,
that the executor ran only once, or that no responses were withheld. A receipt can
be staged again against the same snapshot. Keep one outstanding request per role,
track nonces at the issuer and retain evidence outside the public tree.
The evidence file is separate from the ledger hash chain and existing timestamps.

Run the offline test with node --test tests/portable-invite.test.mjs.
