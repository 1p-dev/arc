---
created: 2026-05-12
---
# Channel reference: email

Email is a first-class channel like Telegram or Slack. Any flow can subscribe to inbound emails by saying so in `## Trigger`. The channel handles IMAP IDLE inbound, SMTP outbound, dedupe, security filters, and bounce routing.

## When the compiler picks this channel

The operator's FLOW.md mentions "email", "inbox", "mail", "reply" (in an email sense). The trigger reads as "when an email arrives", "for every inbound email", "when a customer emails us", etc. `inferChannelName` in the platform matches `\bemail\b` or `\be-mail\b` and emits `{ source: "channel", channel: "email" }` automatically.

Trigger filters the compiler can write in the manifest (all optional):

| Filter key  | Meaning                                                                          |
|-------------|----------------------------------------------------------------------------------|
| `channel`   | Always `"email"` (set automatically when the trigger text mentions email)        |
| `accountId` | The configured email account name (`"sales"`, `"support"`) — required when the operator binds a flow to a specific mailbox |
| `from`      | Array of canonical sender addresses to allow                                     |
| `text`      | Glob match against the stripped body (`*`, `?` supported)                        |
| `textRegex` | Case-insensitive regex against the stripped body                                 |
| `messageType` | `"text"` (default) — emails always normalise to text                           |

Subject filtering is not yet a first-class filter; compile it into the artifact (`if (!subject.toLowerCase().includes(...)) return`) if needed.

## What lands on the artifact's input

The trigger fires with `EASY_FLOW_INPUT_JSON.payload.message` shaped like the standard `channel.message` envelope:

```json
{
  "channel": "email",
  "accountId": "sales",
  "chatId": "alice@example.com",
  "conversationId": "alice@example.com",
  "senderId": "alice@example.com",
  "messageId": "<abc123@mail.gmail.com>",
  "messageType": "text",
  "text": "Hi, can you send me a quote for...",
  "threadId": "<root-message@example.com>",
  "timestamp": 1747037114000
}
```

`chatId` for email is the canonical sender address, NOT prefixed with `email:`. So `stripChannelPrefix` is a no-op here — use the raw value.

## Subject / From / Auth header in `message.text`

The framework `channel.message` envelope was designed for chat channels (Telegram, Slack, WhatsApp) and doesn't carry subject, full From, or auth fields. The email channel works around this by **prepending a small header block to `message.text`**:

```
Subject: <subject>
From: <name <addr>> | <addr>
Auth: dmarc=<status> spf=<status> dkim=<status>

<original body>
```

A blank line separates the header from the original body. Each header line is optional — if the email has no subject, the `Subject:` line is omitted.

Artifacts that care about subject/from/auth parse them out of `msg.text`:

```js
function parseEmailHeader(text) {
  if (typeof text !== "string" || !text.includes("\n\n")) {
    return { subject: null, from: null, auth: null, body: text ?? "" };
  }
  const [headerBlock, ...rest] = text.split("\n\n");
  const body = rest.join("\n\n");
  const subject = headerBlock.match(/^Subject:\s*(.+)$/m)?.[1]?.trim() ?? null;
  const from = headerBlock.match(/^From:\s*(.+)$/m)?.[1]?.trim() ?? null;
  const authMatch = headerBlock.match(/^Auth:\s*(.+)$/m);
  const auth = authMatch
    ? Object.fromEntries(authMatch[1].split(/\s+/).map((kv) => kv.split("=")))
    : null;
  return { subject, from, auth, body };
}
```

Flow triggers that need to match on subject can do so with `filter.textRegex`:

```json
{ "filter": { "channel": "email", "textRegex": "^Subject:.*invoice" } }
```

DMARC enforcement: by default the channel pre-filter is **`requireDmarc: "off"`** — every inbound email is delivered with its auth result in the header block. Flows that need to gate on auth check `parsed.auth.dmarc === "pass"` themselves. Operators who want stricter channel-level rejection set `channels.email.accounts.<id>.filters.requireDmarc` to `"not-fail"` / `"quarantine"` / `"strict"` in `openclaw.json`.

## Outbound: replies and drafts

The compiler has two outbound paths and must pick the right one:

| Goal                                                  | Path                                                                          |
|-------------------------------------------------------|-------------------------------------------------------------------------------|
| Send an email reply that goes out immediately         | `flowdown rpc flow.runtime.tools.call` → `channel_send` (gateway-mediated)    |
| Stage a draft in the operator's Gmail/IMAP Drafts     | Direct IMAP APPEND from the artifact (template `email-draft-reply.mjs`)       |
| Send arbitrary mail (not a reply to an inbound)       | Direct SMTP from the artifact using `smtp.json` credentials                   |

`channel_send` knows how to thread (it reads the inbound's `RootMessageId` / `ReplyToId`) and writes `In-Reply-To` / `References` headers correctly. Direct IMAP/SMTP is only needed for drafts or for sending to non-inbox addresses.

`channel_send` defaults to `awaitReply: false` and that's almost always right for email. Set `awaitReply: true` only when the flow will block-and-wait for the operator's next reply to use as its own input.

## Credentials

| Service                       | File                                                            | Env                          |
|-------------------------------|-----------------------------------------------------------------|------------------------------|
| IMAP (drafts / mailbox read)  | `imap.json` (`{ host, port, secure, user, pass, draftsFolder }`) | `IMAP_CREDENTIALS_PATH`      |
| SMTP outbound (direct)        | `smtp.json` (`{ host, port, secure, user, pass, from }`)         | `SMTP_CREDENTIALS_PATH`      |

Gmail Drafts folder lookup is fiddly — try `[Gmail]/Drafts`, `[Google Mail]/Drafts`, `Drafts`, `INBOX/Drafts` in that order. The `email-draft-reply.mjs` template handles this.

## Smoke input shape

`smokeInput.payload.message` should look like a real production inbound — the runtime hands this to the artifact unchanged during `flow.build` acceptance.

**Critical: real production inbounds do NOT carry `subject` as a separate
field on `message`.** The channel adapter prepends the header block
(`Subject:`, `From:`, `Auth:`) into `message.text` and that's the only
place subject lives. Smoke MUST mirror that, otherwise the artifact
"works" in smoke and silently ignores real emails (real failure
observed 2026-05-15: artifact looked at `message.subject`, found
undefined, dropped every inbound):

```json
{
  "trigger": { "type": "channel.message", "name": "any-email" },
  "payload": {
    "message": {
      "channel": "email",
      "accountId": "sales",
      "chatId": "smoke@example.com",
      "conversationId": "smoke@example.com",
      "senderId": "smoke@example.com",
      "messageId": "<smoke@example.com>",
      "messageType": "text",
      "text": "Subject: smoke subject\nFrom: smoke@example.com\nAuth: dmarc=none spf=none dkim=none\n\nsmoke body"
    }
  }
}
```

The artifact MUST run `parseEmailHeader(msg.text)` first and read
`subject` from there. Do NOT read `msg.subject` directly — that field
is undefined on real production inbounds even when the email had a
subject.

## Manifest example for an email flow

```json
{
  "flowName": "support-triage",
  "flowPath": "flows/support-triage/FLOW.md",
  "sourceHash": "<computed>",
  "artifact": { "command": "node", "args": ["artifact.mjs"], "cwd": "." },
  "triggerSubscriptions": [
    {
      "type": "event",
      "eventType": "channel.message",
      "channel": "email",
      "filter": { "accountId": "support" },
      "description": "Inbound emails on the support mailbox"
    }
  ],
  "smokeInput": { /* see above */ },
  "bindings": {
    "credentials": [
      { "envVar": "IMAP_CREDENTIALS_PATH", "name": "imap" },
      { "envVar": "SMTP_CREDENTIALS_PATH", "name": "smtp" }
    ]
  }
}
```

`triggerSubscriptions` is optional. If you omit it, the platform infers the filter from the FLOW.md `## Trigger` prose — `\bemail\b` → `{ source: "channel", channel: "email" }` with no `accountId` restriction (every account fires). Only set `triggerSubscriptions` when the flow must be scoped to a specific account, sender, or text pattern.

## Reading the inbound: the multi-candidate scan pattern

`rt.input` is one envelope deep on a clean trigger fire, but smoke-tape replay, in-process subagent dispatch, and certain test fixtures wrap it differently. Every channel.message artifact in this codebase has independently re-discovered that you CANNOT rely on a single fixed path like `rt.input.payload.message.subject` — sometimes the same field is at `rt.input.event.payload.message.subject`, sometimes `rt.input.message.subject`, sometimes the bare `rt.input.subject`.

The artifact that ships an email flow MUST scan a small ordered list of candidate paths and pick the first one that looks like an inbound message. The pattern, baked into every working flow (qa-test-email-reply, test-email-prefix, email-weather-bot):

```js
function normaliseIncoming(input) {
  // Channel adapter shape variants seen in the wild:
  //   input.event.payload.message.{subject,text,from,...}  ← real production trigger
  //   input.payload.message.{...}                          ← v4 internal-bus dispatch
  //   input.message.{...}                                  ← in-process subagent
  //   input.event.message.{...}                            ← legacy v3 fixture
  //   input.event.payload                                  ← unwrapped fallback
  //   input.payload                                        ← unwrapped fallback
  //   input                                                ← bare object
  // Pick the first candidate that has any of subject/from/sender/text/body.
  const candidates = [
    input?.event?.payload?.message,
    input?.payload?.message,
    input?.message,
    input?.event?.message,
    input?.event?.payload,
    input?.payload,
    input,
  ];
  for (const c of candidates) {
    if (!c || typeof c !== "object" || Array.isArray(c)) continue;
    if (c.subject || c.from || c.sender || c.text || c.body) return c;
  }
  return null;
}
```

Why so many candidates: the `EASY_FLOW_INPUT_JSON` env var path through `flowArtifactRunner` writes the full event envelope (`{trigger, payload}`); v4's internal bus + `dispatch_channel_event` synthetic path writes `{payload}` only; smoke replay sometimes hands the bare message.

After normalising, also check `senderId` as a fallback for `from` (the `channel.message` envelope uses `senderId` as the canonical address, while `from` may be a structured `{address, name}` object on email or absent altogether).

Combined with the email-specific subject-in-body recovery (next section), the artifact handles every wrapper shape without runtime "missing_incoming_message" failures.

## Pre-existing pitfalls

- **`from` arrives as a structured object on the inbound envelope** (`{ address, name }`), not a bare string. Use `msg.senderId` for the canonical address, or `msg.from?.address` if reading the structured field.
- **`subject` is not part of the standard `channel.message` envelope** — but the email channel includes it. Read `msg.subject` defensively.
- **Bounces never reach flows.** The channel routes them to the operator's inbox as alerts. Flows don't need to filter out bounces.
- **Auto-replies (`Auto-Submitted: auto-replied`) are routed but tagged with `outcome: "autoreply"`.** Most flows should ignore these to avoid loops; the templates include the skip pattern.
- **Each email account is an isolated IMAP connection.** Filtering by `accountId` is the right scoping mechanism, not by `from`-address-belonging-to-our-domain.
