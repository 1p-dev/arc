---
created: 2026-05-12
updated: 2026-09-14
---

# Channel reference: email

Email is a first-class `channel.message` transport. The adapter owns IMAP polling, UID deduplication, sender and authentication policy, SMTP delivery, threading and self-loop protection. A Flowdown artifact consumes the admitted event through the shared runtime contract.

## Manifest contract

An email flow must declare an explicit execution allowlist that is an exact or narrower subset of the operator-sealed readiness contract:

```json
{
  "triggerSubscriptions": [
    {
      "type": "event",
      "eventType": "channel.message",
      "channel": "email",
      "filter": {
        "source": "channel",
        "channel": "email",
        "accountId": "support",
        "from": ["alice@example.com"],
        "messageType": "text"
      },
      "handling": "observe",
      "description": "Inbound support email from an expected sender"
    }
  ]
}
```

`accountId` is the configured account key, not the mailbox address. `from` is the canonical expected sender set and must not be omitted. Two forms are valid:

- **Explicit senders** -- list every expected address, as above. The sealed readiness contract must carry the same set.
- **Wildcard** -- `"from": ["*"]` (the sole entry) when the flow should react to any sender the account admits. The sealed readiness contract must declare `senderIds: ["*"]` to match; a wildcard manifest is never covered by an explicit-sender contract. The wildcard defers sender policy to the account's adapter-owned `filters.allowFrom`: senders outside that allowlist are still dropped at the adapter, so "anyone" means "anyone the operator's account policy admits". To truly accept any sender, the operator must also open the account allowlist (empty `allowFrom`, or a glob such as `*@example.com`).

Every explicit sender must also pass the account's adapter-owned `filters.allowFrom` policy. The manifest and adapter policy are separate gates.

`handling` is a sibling of `filter` and says what the match does with the mail. `"observe"`, the default, runs the flow and leaves the agent its ordinary turn on the same mail. `"handle"` claims the mail for the flow in the `inbound_claim` step: the flow runs exactly as it does under `"observe"`, and no agent turn is made and no per-sender chat is created. A value that is neither is refused when the build is accepted, naming the two it takes. `flowdown-compiler-triggers` owns the rest of that contract, including what a handling row costs a flow that is already live.

The first-class trigger matcher does not filter `subject`. Read the structured subject after admission and branch in the artifact. Do not approximate subject scope with a broad sender or account filter.

## Readiness contract

During the interactive build chat, call `flowdown_check_readiness` with the same account and sender set:

```jsonc
{
  "path": "<absolute FLOW.md path>",
  "workspaceId": "<workspace UUID>",
  "phase": "prebuild",
  "ingress": [
    {
      "id": "support-email",
      "kind": "channel",
      "channel": "email",
      "accountId": "support",
      "senderIds": ["alice@example.com"],
      "messageType": "text"
    }
  ]
}
```

The report checks the configured account, runtime health, adapter-owned admission, exact trigger compatibility and bounded runtime evidence. A provider row marked active proves configuration only; it does not prove an IMAP connection, sender admission or trigger coverage.

## Inbound shape

The Flowdown trigger bridge lifts the email adapter's header block into structured fields and leaves the clean body in `text`:

```json
{
  "channel": "email",
  "accountId": "support",
  "senderId": "alice@example.com",
  "chatId": "alice@example.com",
  "conversationId": "alice@example.com",
  "messageType": "text",
  "messageId": "<full-rfc822-id@example.com>",
  "text": "Clean body text",
  "rawText": "Subject: Question\nFrom: Alice <alice@example.com>\nAuth: dmarc=pass spf=pass dkim=pass\n\nClean body text",
  "subject": "Question",
  "from": { "name": "Alice", "address": "alice@example.com" },
  "auth": { "dmarc": "pass", "spf": "pass", "dkim": "pass" },
  "inReplyTo": "<original-id@example.com>",
  "senderIdentityUnverified": true,
  "timestamp": 1779360123456
}
```

`senderIdentityUnverified` is present only when the receiving server did not confirm the From (see sender trust below); `normaliseInbound(rt).senderIdentityUnverified` is always a boolean. The mail still reaches the flow and the flow decides: skip it or route it for review, and never act on it as the claimed sender's word.

```js
const inbound = normaliseInbound(rt);
if (inbound.ok && inbound.senderIdentityUnverified) {
  return rt.result({ ok: true, code: "skipped_unverified_sender" });
}
```

Use `normaliseInbound(rt)` from `flowdown-runtime/inbound` as the single payload-shape normaliser. It returns the channel, account, transport `senderId`, resolved `contactId` when present, message type, subject, clean text, `senderIdentityUnverified` and raw envelope. Compare channel and manifest address rules with `senderId`; use `contactId` for contact ownership and contact-targeted actions. Do not substitute one identity for the other, maintain a flow-specific candidate-path scanner or parse subject headers from `text`; `rawText` exists only for unusual low-level needs.

Reading through it is unconditional, and acceptance refuses a mail flow that walks the payload itself. What the flow does with the result depends on the trigger row's `inbound.routing`: `"conversation"` (the default) means the flow reads what a person wrote and answers it, so it routes on an `AgentConversation` result rather than on the body text; `"deterministic"` means it decides on the normalised fields alone -- filing, forwarding, or filtering a mail nobody will answer -- and acceptance asks for no router. `flowdown-compiler-triggers` owns the declaration.

At trigger entry, require only the guaranteed envelope fields used by the flow: `channel`, `accountId`, `senderId`, `messageType`, and `text` or `rawText`. Business identifiers belong to the handler's routing logic because the first message in a conversation may not contain an identifier the flow has not issued yet.

For an HTML-only message, `text` can be empty. Save an explicit failure such as `{ok:false, code:"no_text_body"}` rather than crashing or returning a completed process with no result.

## The account's pre-filters run before any flow

`channels.email.accounts.<accountId>.filters` are the adapter's own gates. They run before any flow and before the claim, so a rejected mail never reaches a flow at all whatever its trigger says. They are the operator's to set, through the `gateway` tool's `config.patch`.

The order, first reject wins, with the stage tag each rejection carries in brackets:

`allowFrom` [sender] -> `blockFrom` [blocked-sender] -> `requireDmarc` [dmarc] -> `requireSpf` [spf] -> `requireDkim` [dkim] -> `rejectAutoSubmitted` [autosubmitted] -> `rejectNoReply` [noreply] -> `rejectBulk` [bulk] -> `rejectListUnsubscribe` [list-unsubscribe] -> `requireSubject` [subject-required] -> `blockSubject` [subject] -> `blockBody` [body] -> `maxBodyKb` [body-size] -> `attachment` [attachment] -> `rateLimit` [rate]

`allowFrom` reads From and Sender. `blockFrom` reads From, Sender and Reply-To, so it also blocks a mail whose reply address is the one named. Both take the same entry forms: `alice@example.com`, `@example.com` or `*@example.com`.

`requireSpf` and `requireDkim` each take `off`, `not-fail` or `strict`. `requireDmarc` takes `off`, `not-fail`, `quarantine` or `strict`.

`trustRequiresDmarc` (same four values, default `not-fail`) is not a gate and rejects nothing: a flow receives every mail exactly as before. When an allowlisted sender's mail misses it, the header block gains a line of its own after `Auth:`, `Sender trust: unverified (<reason>)`, the turn carries no owner authority and runs in a chat of its own; the `Auth:` line itself is unchanged, and the flow's trigger sees the mail as before, with `senderIdentityUnverified: true` added to the `channel.message` event (read it through `normaliseInbound`, above, and branch on it). Such a mail never answers a flow's ask, even one sent to the address it claims. All auth verdicts come from the receiving server's own `Authentication-Results`, the block at the top of the message, never a header further down.

The owner-only `channel_inbound` tool with action `test_filters` is the dry run: give it a sender and a subject and it reports every gate in order as accept, reject or off, plus all three auth verdicts and the resolved sender set, sending nothing. Reach for it before asking the operator to widen a filter, and before concluding the flow's trigger is at fault.

A mail no flow claimed reaches the agent unless the account says otherwise: `channels.email.accounts.<accountId>.inbound.unclaimed` is `"agent"` (the default) or `"none"`, with `channels.email.inbound.unclaimed` as the channel-wide fallback. `none` means no agent turn and no chat, while observers still fire, so an observing flow still runs on a mail the agent never sees.

## Adapter admission and self-loop rules

The adapter drops a sender that does not match `filters.allowFrom` before Flowdown sees an event. Include every expected human sender, automated service sender and authorised test sender in readiness; never assume a connected account admits them. Under a wildcard contract the readiness report instead states the allowlist's configuration (`email_sender_policy_deferred`), because admission is per message: check that the operator's `allowFrom` actually admits the senders the flow is meant to serve.

The adapter also rejects mail whose `From` matches the listening account's own address. This prevents reply loops. Test from a different admitted address. If the operator intends to initiate the flow from the same mailbox, use another admitted address or another channel rather than weakening the guard.

Inbound deduplication uses a persisted per-account IMAP UID cursor, not the shared `\\Seen` flag. Artifact code must not inspect or change read state. The adapter owns first-connect behaviour, cursor recovery and UIDVALIDITY resets.

## Outbound email

Send through `HumanConversation.send` or `.ask` only. There is no flow-level SMTP or IMAP module and raw `rt.send` is WebSocket transport, not a channel API. Do not use `nodemailer`, direct SMTP, credential files or a hand-written draft path.

Every outbound email must carry an intentional subject. Set it per call or as the conversation default. A reply should preserve threading with `inReplyTo` and use a single `Re:` prefix. The runtime's derived-subject fallback is defence in depth, not a compiler default.

The configured account controls the outbound `From` identity. Generated code cannot override it. It may choose the recipient, subject, text and supported threading metadata.

## Acceptance fixture

Each material branch gets a separate modern `smokeRuns[]` case. Its sender must be covered by both the manifest filter and sealed readiness contract:

```json
{
  "name": "support-question",
  "expectedResult": { "code": "handled_support_question" },
  "trigger": {
    "payload": {
      "contactId": "alice",
      "message": {
        "channel": "email",
        "accountId": "support",
        "senderId": "alice@example.com",
        "chatId": "alice@example.com",
        "conversationId": "alice@example.com",
        "messageType": "text",
        "messageId": "<smoke-1@example.com>",
        "subject": "Question",
        "text": "Please help with order 42"
      }
    }
  },
  "tape": []
}
```

Acceptance runs with external effects disabled. It proves the artifact handles an already-admitted event; it does not prove IMAP delivery, adapter admission or natural trigger dispatch.

For a known sender, include both the real `message.senderId` address and resolved `payload.contactId` in at least one qualifying acceptance case and assert the selected branch. An unselected-sender case alone cannot prove that address and contact identities remain distinct.

## Diagnosing a missing event

Run the phased readiness check and inspect its bounded runtime evidence in this order: account configured, running and connected; IMAP fetched; pipeline admitted or rejected; trigger matched or missed; attributed natural fire. Correct the owning account policy or exact trigger filter, then retry with an operator-authorised real sender.

Until that evidence identifies the precise mechanism, say the problem *might* be a platform issue. Once known, name that mechanism; never state the generic platform-issue label as fact.
