---
name: flowdown-compiler-email-channel
description: "Contract for the email channel adapter — how a Flowdown flow triggers on inbound email, sends outbound email via SMTP, and avoids the email-specific failure modes (self-loops, allowlist gating, UID cursor independence from \\Seen flag). Load when a FLOW.md has a channel.message trigger on email OR sends email via the channel."
color: indigo
emoji: "✉️"
disable-model-invocation: true
metadata:
  openclaw:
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
The account id is the openclaw config key — NOT the email address. Trigger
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
        "accountId": "acme",    // openclaw config key, not address
        "messageType": "text"           // only kind email channel emits
        // Optional: from: ["sender@..."] to narrow further
        // Optional: subjectRegex: "^Re: " to narrow further
      },
      "description": "Inbound email arrives for monitoring"
    }
  ]
}
```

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
  "timestamp": 1779360123456
}
```

Read `payload.message.subject` / `.text` / `.senderId` / `.from.address`
in the artifact's main(). `text` is the clean body — quote-stripped
and with the header block removed; `rawText` keeps the original if you
need it. For HTML-only emails `text` may be empty — surface as
`{ok: false, code: "no_text_body"}` rather than crashing.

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
- **Test sends from outside the account address.** Don't test with
  the operator's own address as `From` — the self-loop guard will
  drop it before the flow ever sees it. Use a different sender on the
  account's `allowFrom` list (see below).

### 2. allowFrom allowlist — sender must be whitelisted

The account's openclaw.json config has `filters.allowFrom`. Inbound
is dropped at pipeline stage if the sender isn't in the list (or doesn't
match a wildcard pattern). The compiler doesn't write to this list, but
the flow author / build chat should know:

- For tests: ensure the test sender address is in `allowFrom` BEFORE
  firing test emails. Otherwise the adapter rejects silently and the
  flow looks broken when it's actually working.
- For production: the operator manages `allowFrom` via the email config
  UI. Compile-time, the worker just trusts whatever's configured.
- Common patterns: `"ops@example.com"`, `"ops-alt@example.com"`,
  `"*@brevo.com"`, `"*@sendinblue.com"`.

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
- Cursor survives restarts. A message that arrives while the gateway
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
  (gateway fallback, see below).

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
helper) set the subject via **`metadata.subject`** — the gateway's
ask_human delivery reads it from there. `notify_human` takes a top-level
`subject`.

**Gateway fallback (defence in depth, not a substitute):** if a send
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
    "contactId": null
  }
}
```

Smoke runs with `FLOWDOWN_ACCEPTANCE_SMOKE=1` so the artifact's outbound
SMTP calls are dry-runs (no real email sent). The smoke tape proves
the wake loop is correct against the declared trigger shape.

## What to verify in pre-flight

Before `flow_build`, the worker confirms:

- [ ] **Account exists** — `flow.providers.list({workspaceId})` shows
  `channel-message-<channel>-<accountId>` with `state: "active"`. (After
  the reconciler fix, this is gated only on `openclaw.json.channels.email.accounts.<id>.enabled`.)
- [ ] **Channel connection is healthy** — the trusted email adapter has its
  native vault references and integration grants. The flow artifact receives no
  IMAP or SMTP password. If an old account still expects `imap.json`,
  `smtp.json` or ENV, stop and load `heal-vault-migration`.
- [ ] **allowFrom includes any contacts the flow expects to hear from**
  — if the FLOW.md targets `contact:alice` and the contact's address
  isn't in `allowFrom`, the adapter will drop alice's reply. Surface
  this as a build-chat gap, don't silently compile.
- [ ] **Subject filter (if any) doesn't match own outbound** — avoid
  the subject-prefix self-loop.
- [ ] **Operator kick-off reachable** — if the FLOW.md says the
  operator triggers the flow via this email account (e.g. "When Frank
  starts a new campaign…"), check the operator contact has at least
  one email channel address that is NOT the account's own listening
  address. The self-loop guard rejects inbound from `From == account
  address` — so an operator whose only email is the listening address
  CANNOT kick off via email. Two ways to satisfy this:

    1. Operator has a second email address (e.g. `ops-alt@example.com`
       as an alternate channel for contact `frank` whose primary is
       `ops@example.com`). Verify it's in `contact_channels` for
       the operator contact AND in `allowFrom`.
    2. Operator kicks off via a different channel entirely (telegram,
       direct API). Confirm with build chat that this is intended;
       generated `isLikelyOperator` should reflect the chosen channel.

  If neither holds, surface as a build-chat gap. Don't silently compile
  a flow whose operator can't reach it — that's an invisible deadlock.

## Why the self-loop guard makes operator kick-off subtle

The same guard that prevents a flow from re-triggering itself on its
own outbound also blocks the operator from triggering it via their own
account address. This is correct adapter behaviour — there's no way for
the adapter to distinguish "human at this mailbox typed a new
instruction" from "automated send from this mailbox bouncing back". The
solution is always at the contacts layer: register a different operator
address, or kick off via a different channel.

## When the adapter is misbehaving — debug ladder

1. **Sender allowlisted?** Check `openclaw.json` → `channels.email.accounts.<id>.filters.allowFrom`. If your test address isn't there, the inbound was rejected.
2. **Provider active?** `sqlite3 "${OPENCLAW_STATE_DIR:-$HOME/.openclaw}/jobs/orchestration.db" "SELECT state FROM flow_providers WHERE id='channel-message-email-<accountId>'"` should return `active`. If not, check `openclaw.json.channels.email.accounts.<id>.enabled !== false` (the reconciler reads this).
3. **IMAP connected?** `journalctl --user -u openclaw-gateway | grep "imap connected.*<accountId>"` — should appear within 5s of provider activation.
4. **Fetch happening?** `... | grep "imap fetched uid="` — if no fetches after sending a known-good test email, the cursor may be ahead of your message (rare; would need a restart bug) OR Gmail hasn't delivered yet (wait 30s).
5. **Pipeline outcome?** `... | grep "pipeline outcome="` — possible: `accept`, `reject stage=self-loop`, `reject stage=allowlist`, `reject stage=dedupe`. Each one tells you exactly why.
6. **Trigger filter match?** Inbound passed pipeline but no flow_run created → the trigger filter doesn't match the inbound. Compare `manifest.triggerSubscriptions[0].filter` to the actual `channel.message` event payload.

## Load alongside

- [[flowdown-compiler-triggers]] — generic trigger declarations (channel.message,
  cron, webhook). This skill is the email-specific addendum.
- [[flowdown-compiler-credentials]] — how SMTP/IMAP credentials are
  referenced from the artifact.
- [[email-connect]] — operator-facing skill for setting up the email
  account. NOT for the compiler; for the build chat.
- [[contacts-system]] — how sender addresses resolve to `contactId` on
  inbound (populates `payload.contactId`).
