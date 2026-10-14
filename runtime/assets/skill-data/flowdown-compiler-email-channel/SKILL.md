---
name: flowdown-compiler-email-channel
description: "Contract for the email channel adapter — how a Flowdown flow triggers on inbound email, sends outbound email via SMTP, and avoids the email-specific failure modes (self-loops, allowlist gating, UID cursor independence from \\Seen flag). Load when a FLOW.md has a channel.message trigger on email OR sends email via the channel."
color: indigo
emoji: "✉️"
disable-model-invocation: true
metadata:
  player-one:
    emoji: "✉️"
tier: core
tags: [flowdown, compile, channel, email]
---

# Flowdown Compiler — Email channel contract

Email is one of the channel.message providers (alongside telegram,
whatsapp, slack, web). Most of the channel surface is the same. This
skill covers what's specific to email — the things the compiler must
get right or the flow silently breaks.

## How email integrates with the runtime

```text
inbound mail  →  IMAP poller (per account)  →  channel adapter pipeline
                                                  ↓ accept
                                              channel.message event
                                                  ↓ match
                                              flow trigger fires
                                                  ↓
                                              rt.input.payload.message
```

```text
outbound (from artifact)  →  send/notify/ask verbs  →  SMTP adapter
                                                          ↓
                                                       Gmail/Brevo/etc.
                                                          ↓
                                                       recipient inbox
```

There's one **account** per mailbox (e.g. `acme` = `ops@example.com`).
The account id is the Player One config key — NOT the email address. Trigger
filters use the account id.

## Trigger shape (in manifest.json)

```jsonc
{
  "triggerSubscriptions": [
    {
      "type": "event",
      "eventType": "channel.message",
      "channel": "email",
      "filter": {
        "source": "channel",
        "channel": "email",
        "accountId": "acme",                  // Player One config key, not address
        "from": ["alice@example.com"],         // exact expected sender set
        "messageType": "text"                  // only kind email channel emits
      },
      "handling": "observe",                   // or "handle": the flow takes the message
      "description": "Inbound email arrives for monitoring"
    }
  ]
}
```

The manifest filter is an execution allowlist, not optional decoration. For activation it must be an exact or narrower subset of the sealed readiness contract: exact `source`, `channel`, `accountId`, explicit `from`, and `messageType` when the contract declares one. Branch on subject inside the artifact; subject is not a first-class trigger filter.

`handling` is a sibling of `filter` and says what the match does with the mail. `"observe"`, the default, runs the flow and leaves the agent its ordinary turn on the same mail. `"handle"` claims the mail for the flow in the `inbound_claim` step: the flow runs exactly as it does under `"observe"`, and no agent turn is made and no per-sender chat is created. A value that is neither is refused when the build is accepted, naming the two it takes. `flowdown-compiler-triggers` owns the rest of that contract, including what a handling row costs a flow that is already live.

`from` accepts a wildcard: `"from": ["*"]` (the sole entry) means "any sender the account's adapter policy admits". It requires a sealed readiness contract with `senderIds: ["*"]` -- an explicit-sender contract never covers a wildcard manifest, and vice versa a wildcard contract covers `["*"]` or any narrower explicit list, but never an omitted `from`. The wildcard does not widen actual admission: the account's `filters.allowFrom` still drops unlisted senders at the adapter. Use it for flows that should serve whoever the operator has admitted (for example a shared support mailbox); use explicit senders when the flow is for known parties.

Acceptance fixtures describe an event after adapter admission; they do not redefine the adapter contract. Email fixtures use `messageType: "text"`. Never infer another transport value from a synthetic fixture.

## Inbound shape (what `rt.input.payload.message` looks like)

```jsonc
{
  "channel": "email",
  "accountId": "acme",
  "senderId": "alice@example.com",         // = the From address
  "chatId": "alice@example.com",           // = senderId for email; threading uses Message-ID separately
  "conversationId": "alice@example.com",   // same
  "messageType": "text",
  "messageId": "<full-rfc822-id@host>",    // for In-Reply-To threading
  "text": "Body of the email, clean.",     // body only — subject/from/auth are separate
  "rawText": "Subject: ...\nFrom: ...\n\nBody...",  // original including header block
  "subject": "Weather: London",
  "from": { "name": "Alice Example", "address": "alice@example.com" },
  "auth": { "dmarc": "none", "spf": "pass", "dkim": "pass" },
  "inReplyTo": "<original-id@host>",       // present on replies
  "senderIdentityUnverified": true,        // present only when the sender check failed
  "timestamp": 1779360123456
}
```

Read `payload.message.subject` / `.text` / `.senderId` / `.from.address`
in the artifact's main(). `text` is the clean body — quote-stripped
and with the header block removed; `rawText` keeps the original if you
need it. For HTML-only emails `text` may be empty — surface as
`{ok: false, code: "no_text_body"}` rather than crashing.

`senderIdentityUnverified` is on the event only when the receiving server did not confirm the From (sender trust, below); `normaliseInbound(rt).senderIdentityUnverified` is always a boolean. The mail still reaches the flow, and what to do with it is the flow's call: the sender is unconfirmed, so do not treat the mail as the claimed sender's word. Branch on it before acting:

```js
const inbound = normaliseInbound(rt);
if (inbound.ok && inbound.senderIdentityUnverified) {
  // Skip it, or route it for review; never act on it as the claimed sender.
  return rt.result({ ok: true, code: "skipped_unverified_sender" });
}
```

When the contacts directory recognises the sender, the event also carries `payload.contactId`. `normaliseInbound(rt)` preserves the transport address as `senderId` and returns the directory identity separately as `contactId`. Compare manifest and address allowlists with `senderId`; use `contactId` for contact ownership, conversation matching and contact-targeted actions. Never compare a contact id with an email-address list.

## What to validate at trigger entry (envelope only)

The trigger validator MUST only check fields the email channel
guarantees on every inbound: `channel`, `accountId`, `senderId`,
`messageType`, and `text || rawText`. That's the envelope contract.

Do NOT require business-domain fields at trigger entry. The first
inbound of any campaign / conversation / ticket-style flow can't
carry an identifier the flow hasn't issued yet — rejecting
"`payload.campaignRef` missing" at entry makes the kick-off case
impossible. Parse business state INSIDE the handler from the
inbound + flow state; branch into "new" / "reply on existing" /
"unmatched"; that's not a validation failure, it's routing.

## The account's pre-filters run before any flow

`channels.email.accounts.<accountId>.filters` are the adapter's own gates. They run before any flow and before the claim, so a rejected mail never reaches a flow at all whatever its trigger says. They are the operator's to set, through the `gateway` tool's `config.patch`.

The order, first reject wins, with the stage tag each rejection carries in brackets:

`allowFrom` [sender] -> `blockFrom` [blocked-sender] -> `requireDmarc` [dmarc] -> `requireSpf` [spf] -> `requireDkim` [dkim] -> `rejectAutoSubmitted` [autosubmitted] -> `rejectNoReply` [noreply] -> `rejectBulk` [bulk] -> `rejectListUnsubscribe` [list-unsubscribe] -> `requireSubject` [subject-required] -> `blockSubject` [subject] -> `blockBody` [body] -> `maxBodyKb` [body-size] -> `attachment` [attachment] -> `rateLimit` [rate]

`allowFrom` reads From and Sender. `blockFrom` reads From, Sender and Reply-To, so it also blocks a mail whose reply address is the one named. Both take the same entry forms: `alice@example.com`, `@example.com` or `*@example.com`.

`requireSpf` and `requireDkim` each take `off`, `not-fail` or `strict`. `requireDmarc` takes `off`, `not-fail`, `quarantine` or `strict`.

`trustRequiresDmarc` (same four values, default `not-fail`) is not a gate and rejects nothing: a flow receives every mail exactly as before. When an allowlisted sender's mail misses it, the header block gains a line of its own after `Auth:`, `Sender trust: unverified (<reason>)`, the turn carries no owner authority and runs in a chat of its own; the `Auth:` line itself is unchanged, and the flow's trigger sees the mail as before, with `senderIdentityUnverified: true` added to the `channel.message` event (read it through `normaliseInbound`, above, and branch on it). Such a mail never answers a flow's ask, even one sent to the address it claims. All auth verdicts come from the receiving server's own `Authentication-Results`, the block at the top of the message, never a header further down.

The owner-only `channel_inbound` tool with action `test_filters` is the dry run: give it a sender and a subject and it reports every gate in order as accept, reject or off, plus all three auth verdicts and the resolved sender set, sending nothing. Reach for it before asking the operator to widen a filter, and before concluding the flow's trigger is at fault.

A mail no flow claimed reaches the agent unless the account says otherwise: `channels.email.accounts.<accountId>.inbound.unclaimed` is `"agent"` (the default) or `"none"`, with `channels.email.inbound.unclaimed` as the channel-wide fallback. `none` means no agent turn and no chat, while observers still fire, so an observing flow still runs on a mail the agent never sees.

## Failure modes the compiler MUST handle

### 1. Self-loop guard — the flow's own outbound doesn't re-trigger it

The email channel adapter rejects any inbound where `From` matches the
account's own address (`pipeline outcome=reject stage=self-loop`).
**This is intentional** — without it, a flow that replies to an inbound
would immediately receive its own reply as a new inbound and loop.

What this means for the compiler:

- A flow that sends a reply via the account it's listening on doesn't
  need to worry about loop detection in artifact code — the adapter
  handles it.
- A flow that watches account A and sends via account B (different
  mailbox) loses this guard and MUST not produce inbound that would
  trip its own trigger filter.
- **Check the exact live-test sender before asking for the test.** A wildcard readiness contract means any sender the adapter admits; it does not admit the listening account's own address. Check the planned `From` address through adapter admission, then use another admitted sender or another kick-off channel if it is the account address. Never count a send from the listening mailbox as natural ingress proof.

### 2. allowFrom allowlist — sender must be whitelisted

The account configuration has `filters.allowFrom`. Inbound is dropped at the adapter boundary when the canonical sender does not match an entry or wildcard. This adapter policy and the flow manifest's `filter.from` are separate gates; every expected sender must pass both.

- Include each expected human, service sender and authorised test sender as a `channel` ingress expectation in `flowdown_check_readiness`, then copy that exact or narrower set into the manifest's `filter.from`.
- The readiness tool calls the adapter-owned admission check, so its exact canonicalisation and wildcard semantics remain authoritative.
- A denied sender blocks readiness. Surface the missing policy entry; never edit the allowlist from the compiler.
- For a wildcard contract (`senderIds: ["*"]`) the admission check reports `email_sender_policy_deferred` with the allowlist's entry count instead of a per-sender verdict. Confirm with the operator that `filters.allowFrom` admits the senders the flow is meant to serve -- a wildcard flow behind a narrow allowlist silently receives only the allowlisted senders.

### 3. UID cursor — independent of the user's reading state

The email adapter dedupes inbound by a per-account **UID cursor**
persisted on disk — NOT by the IMAP `\Seen` flag. This is critical
because `\Seen` is shared with the operator's normal mail clients
(Gmail web, mobile, etc.): if the operator reads a message before the
adapter processes it, a `\Seen`-filtered fetch makes the message
invisible to the adapter forever.

What this means for the compiler:

- **Don't write artifact code that touches `\Seen` or unread state.**
  The runtime owns that; trust it.
- **`processExisting: true` on the IMAP config** means: on first connect
  with no cursor yet, process all existing UNREAD-OR-READ messages
  (cursor seeded at 0). `false` means: skip to current tail (cursor
  seeded at uidNext-1, only new arrivals processed). The compiler
  shouldn't set this field — it's an account-level config the operator
  controls.
- Cursor survives restarts. A message that arrives while the runtime
  is down WILL be processed when it comes back up — regardless of
  whether anyone read the message in the meantime.
- UIDVALIDITY changes (rare; Gmail rebuilds the mailbox) reset the
  cursor to tail. Old UIDs become meaningless; everything before the
  rebuild is treated as "already processed".

### 4. Subject-prefix triggers — avoid self-trigger loops

A flow with a subject-prefix filter (`subject` starts with `"Weather:"`)
that replies with `subject: "Re: Weather: <city>"` won't loop because
`"Re: Weather:"` doesn't start with `"Weather:"`. But:

- A flow that replies with the SAME subject (no `Re:` prefix) WILL
  re-trigger itself (assuming the sender isn't the account address).
  Use the `Re:` convention for replies, OR be careful with the trigger's
  subject filter.
- A flow that wants to handle BOTH new emails and replies needs two
  triggers (or one looser filter) and an in-artifact branch.

### 5. Outbound `from` defaults to the account address

When the artifact calls `send` / `notify_human` / `ask_human` against
the email channel, the runtime's SMTP adapter sends FROM the account's
configured `from` (e.g. `"Frank <ops@example.com>"`). The artifact
should NOT try to override the `from` — that path doesn't exist in the
runtime SDK by design (anti-spoofing).

What the artifact CAN control:

- `subject`, `text`, recipient (`to`)
- Threading: pass `inReplyTo` and `references` for proper Re: threading
  (per RFC 5322)
- The runtime adds a `Re:` prefix automatically when `replyToMode:
  "thread"` is configured on the account and the original `Message-Id`
  is passed via `inReplyTo`.

**There is no `rt.send`, no direct SMTP, no per-flow `email-io.mjs`.**
The ONLY way a flow sends email is through the conversation primitives /
runtime verbs: `HumanConversation.send` / `.ask` (→ `notify_human` /
`ask_human`). Do NOT invent a channel-send method or hand-roll an SMTP
module in the artifact — `rt.send` is the low-level WebSocket transport,
not a channel API, and a frame sent through it is silently dropped (no
email, no error). If you find yourself writing `nodemailer`,
`createTransport`, or `rt.send({channel:"email"})`, stop: use
`HumanConversation`.

### 6. Every outbound email MUST set a subject

An email with an empty subject reads as broken to the recipient and many
servers score it as spam. So **every** `send`/`ask` that may land on email
MUST carry a subject. The compiler is responsible for this — it is not
optional polish.

How to set it through the v5 primitives (`HumanConversation`):

- **`send(message, { subject })`** and **`ask(step, prompt, schema, {
  subject })`** both take a per-call `subject`.
- The `HumanConversation` constructor takes a conversation-level
  `subject` default — set it once when every message in that conversation
  shares a subject (e.g. a daily digest), and individual calls inherit it.
- Subject precedence: per-call `opts.subject` → conversation `subject` →
  (runtime fallback, see below).

Two subject shapes, by direction:

- **New outbound** (operator notification, a fresh ask): a short,
  descriptive subject — `"Approval needed: <summary> (<ref>)"`,
  `"Support ticket digest — <date>"`. Drive it from a `defaultConfig`
  template so the operator can tune it (`approvalSubjectTemplate` etc.).
- **A reply to an inbound** (answering the person who emailed in): thread
  on their original with `"Re: <their subject>"`. Read the original from
  `normaliseInbound(rt).subject`, remember it on your state record, and
  build the reply subject with a small helper that avoids double-prefixing
  an already-`Re:` subject. See `examples/approval-request` (requester
  replies) and `examples/race-asks` (reporter reply) for the pattern.

Raw-verb sends (a flow that calls `rt.askHuman` directly, e.g. the race
helper) set the subject via **`metadata.subject`** — the runtime's
ask_human delivery reads it from there. `notify_human` takes a top-level
`subject`.

**Runtime fallback (defence in depth, not a substitute):** if a send
reaches the email adapter with no subject, the runtime now derives one
from the first meaningful line of the body rather than emitting an empty
subject. Rely on this only as a safety net — a flow that leans on it
produces vague subjects like the first sentence of the body. Always set
an explicit, intentional subject in the artifact.

A lint/preflight check should flag any email-channel flow whose outbound
`send`/`ask` calls pass no subject (per-call or conversation-level).

## Smoke-tape entries for email-trigger flows

A smoke entry simulates an inbound message hitting the trigger.
Minimum fields:

```jsonc
{
  "for": "trigger:channel.message:email",
  "payload": {
    "message": {
      "channel": "email",
      "accountId": "acme",
      "senderId": "alice@example.com",
      "chatId": "alice@example.com",
      "messageType": "text",
      "text": "Smoke body — keep short",
      "subject": "Weather: SmokeCity",
      "ts": 1700000000000,
      "messageId": "<smoke-1@example.com>"
    },
    "contactId": "alice"
  }
}
```

Smoke runs with `FLOWDOWN_ACCEPTANCE_SMOKE=1` so the artifact's outbound
SMTP calls are dry-runs (no real email sent). The smoke tape proves
the wake loop is correct against the declared trigger shape.

For a known sender, include both its real `message.senderId` address and resolved `payload.contactId` in at least one qualifying acceptance case. Assert the selected branch, not only the unselected-sender branch. This reproduces the live channel boundary and catches address/contact identity substitution.

## Readiness inputs and remediation

For each email ingress, pass `channel: "email"`, the configured `accountId`, every expected address in `senderIds`, optional `conversationId`, and `messageType: "text"` to `flowdown_check_readiness`. The shared preflight skill owns when to call it and how to interpret build versus activation readiness. A configured or active provider alone is not evidence that IMAP is connected, the sender is admitted, or the trigger filter covers the event.

The email-specific fixes are:

- account missing or disabled: return to the build chat to connect or enable the intended inbox;
- account unhealthy or disconnected: use the report's bounded channel-status and runtime evidence before changing anything;
- sender denied: ask the operator to add the exact sender or an intentionally scoped pattern in the email settings;
- self-loop denial: use a different sender address or a different kick-off route;
- trigger near-miss: align `accountId`, `messageType`, sender and subject filters with the admitted event;
- legacy file or environment credentials: stop and use the supported connection migration.

If the operator is expected to start the flow from the same address as the listening inbox, the self-loop guard makes that route impossible. Use a second operator address admitted by policy or a different channel. Do not weaken the guard.

## Why the self-loop guard makes operator kick-off subtle

The same guard that prevents a flow from re-triggering itself on its
own outbound also blocks the operator from triggering it via their own
account address. This is correct adapter behaviour — there's no way for
the adapter to distinguish "human at this mailbox typed a new
instruction" from "automated send from this mailbox bouncing back". The
solution is always at the contacts layer: register a different operator
address, or kick off via a different channel.

## When delivery is unexplained

Run `flowdown_check_readiness` first. It checks configured provider state, live channel status, adapter-owned admission and trigger compatibility, then uses bounded runtime evidence for the remaining gap. Do not reproduce its checks with raw database queries or unbounded log searches.

If the report cannot isolate the cause, say it *might* be a platform issue and include the unknown check. Once the cause is known, name the precise mechanism. Never state the generic platform-issue label as fact.

## Load alongside

- [[flowdown-compiler-triggers]] — generic trigger declarations (channel.message,
  cron, webhook). This skill is the email-specific addendum.
- [[flowdown-compiler-credentials]] — how SMTP/IMAP credentials are
  referenced from the artifact.
- [[email-connect]] — operator-facing skill for setting up the email
  account. NOT for the compiler; for the build chat.
- [[contacts-system]] — how sender addresses resolve to `contactId` on
  inbound (populates `payload.contactId`).
