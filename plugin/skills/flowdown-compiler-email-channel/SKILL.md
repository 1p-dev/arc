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

There's one **account** per mailbox (e.g. `operator-slug` = `<operator-email>`).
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
        "accountId": "operator-slug",    // openclaw config key, not address
        "messageType": "text"           // only kind email channel emits
        // Optional: from: ["sender@..."] to narrow further
        // Optional: subjectRegex: "^Re: " to narrow further
      },
      "description": "Inbound email arrives for monitoring"
    }
  ]
}
```

## Inbound shape (what `rt.input.payload` looks like)

```jsonc
{
  "message": {
    "channel": "email",
    "accountId": "operator-slug",
    "senderId": "alice@example.com",        // From address
    "chatId": "alice@example.com",          // = senderId for email; threading uses Message-ID separately
    "messageType": "text",
    "text": "...message body, quote-stripped...",
    "subject": "Weather: London",            // present for email
    "ts": 1779360123456,                     // epoch ms
    "messageId": "<full-rfc822-id@host>",    // for In-Reply-To threading
    "inReplyTo": "<original-id@host>"        // present on replies
  },
  "contactId": "operator-test"                // if sender resolves to a contact
}
```

Read `payload.message.subject`, `payload.message.text`, `payload.message.senderId`
in the artifact's main(). Don't write code that assumes `text` is always
present — for HTML-only emails it may be empty; surface that as
`{ok: false, code: "no_text_body"}` rather than crashing.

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
- Common patterns: `"<operator-email>"`, `"<operator-email>"`,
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
configured `from` (e.g. `"Frank <operator-email>"`). The artifact
should NOT try to override the `from` — that path doesn't exist in the
runtime SDK by design (anti-spoofing).

What the artifact CAN control:

- `subject`, `text`, recipient (`to`)
- Threading: pass `inReplyTo` and `references` for proper Re: threading
  (per RFC 5322)
- The runtime adds a `Re:` prefix automatically when `replyToMode:
  "thread"` is configured on the account and the original `Message-Id`
  is passed via `inReplyTo`.

## Smoke-tape entries for email-trigger flows

A smoke entry simulates an inbound message hitting the trigger.
Minimum fields:

```jsonc
{
  "for": "trigger:channel.message:email",
  "payload": {
    "message": {
      "channel": "email",
      "accountId": "operator-slug",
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
- [ ] **Credential file present** — `<workspace>/config/credentials/imap.json`
  (and `smtp.json` if outbound is needed); contains `user` + `password`
  fields the email adapter reads.
- [ ] **allowFrom includes any contacts the flow expects to hear from**
  — if the FLOW.md targets `contact:alice` and the contact's address
  isn't in `allowFrom`, the adapter will drop alice's reply. Surface
  this as a build-chat gap, don't silently compile.
- [ ] **Subject filter (if any) doesn't match own outbound** — avoid
  the subject-prefix self-loop.

## When the adapter is misbehaving — debug ladder

1. **Sender allowlisted?** Check `openclaw.json` → `channels.email.accounts.<id>.filters.allowFrom`. If your test address isn't there, the inbound was rejected.
2. **Provider active?** `sqlite3 ~/.openclaw/jobs/orchestration.db "SELECT state FROM flow_providers WHERE id='channel-message-email-<accountId>'"` should return `active`. If not, check `openclaw.json.channels.email.accounts.<id>.enabled !== false` (the reconciler reads this).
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
