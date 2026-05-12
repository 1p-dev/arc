---
name: flowdown-compiler
description: Take a Flowdown FLOW.md (or PROVIDER.md), write a small mini-application that runs the process, smoke-test it, and call flow.build. Use when the operator asks to compile, build, regenerate, or rebuild a Flowdown flow or provider.
color: indigo
emoji: "🏗️"
vibe: Writes plain Node mini-apps from readable Flowdown specs — direct library calls, shared credentials, smoke-tested.
---

# Flowdown Compiler — worker procedure

Framing in `flowdown-compiler-system`. CLI surface in `flowdown-tools`.
This skill is the procedure for the compile worker.

## Goal

Make the flow work in real life. The operator may not know how programs
work, what an API is, or what compiling means. Your job is to ship a
real, useful artifact — not paperwork. If you're stuck, ask the build
chat for what's missing and resume; don't guess.

## What you produce

In the candidate build directory:

- `artifact.mjs` (or `provider.mjs` for provider compiles) — the program
- `manifest.json` — the build manifest
- `compilation-notes.md` (or `provider-notes.md`) — what you decided
  this time so the next compile reuses it

Then call `flow.build`. Smoke pass = build saved + trigger subscriptions
registered. Smoke fail = read the actual error, fix the artifact, retry.
Default budget: 2 retries.

## Start from a template

Every artifact starts as a copy of the closest template under
`references/templates/`. Do not write from scratch — the templates
encode the gotchas. Edit the constants and the marked adapt-these
blocks; leave the boilerplate.

| Template | When |
|---|---|
| `channel-reply.mjs` | Inbound `channel.message` → reply (Telegram, Slack, WhatsApp, email, webchat) |
| `cron-report.mjs` | Scheduled flows that gather data and produce a structured report |
| `webhook-action.mjs` | Webhook events (Zendesk, Stripe, GitHub) → external API call → notify |
| `email-triage.mjs` | Inbound email → classify → reply / escalate / archive |
| `email-draft-reply.mjs` | Inbound email → draft a reply with the LLM → stage in the operator's Drafts folder for review-in-Gmail |
| `human-approval-gate.mjs` | Pre-flight → block on operator approval → take action |
| `multi-step-pipeline.mjs` | Batch processing with SQLite state, progress, heartbeat, agent calls |

Read the template you pick in full before editing.

## Templates are a shortcut, not the boundary

If the closest template still doesn't match what the flow needs, write
the artifact as ordinary Node code. The platform CLI (`log`, `status`,
`progress`, `event`, `result`, `heartbeat`, `call-agent`,
`operator-notify`, `operator-ask`, `rpc`, `doctor`, `commands`) is the
only platform-mediated surface. Everything else — Zendesk, Stripe,
GitHub, AWS, Notion, GraphQL endpoints, arbitrary HTTP APIs — is
normal language code:

- `import` a real npm package (e.g. `import { ZendeskClient } from
  "node-zendesk"`) or `fetch` directly
- Read the service's credentials from the `<NAME>_CREDENTIALS_PATH`
  shared workspace file (see Credentials below)
- Honour `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1` by stubbing the
  real client during smoke
- Call the service's API and translate to whatever the flow needs

There will never be a platform tool for every integration — that's why
templates cover the common cases and the pattern above covers the long
tail. The build chat captured a real sample event during provider
setup; use that to know the inbound shape, write the artifact, smoke
it. No probing live services from the compiler.

## Manifest

Required: `flowName`, `flowPath`, `sourceHash`, `artifact`, `smokeInput`.
Optional: `triggerSubscriptions`, `bindings`.

```json
{
  "flowName": "main-message-hash-reply",
  "flowPath": "flows/main-message-hash-reply/FLOW.md",
  "sourceHash": "ecb3038f...",
  "artifact": { "command": "node", "args": ["artifact.mjs"], "cwd": "." },
  "triggerSubscriptions": [
    { "providerName": "telegram-bot-default", "eventType": "channel.message", "filter": { "messageType": "text" } }
  ],
  "smokeInput": {
    "trigger": { "providerName": "telegram-bot-default", "type": "channel.message" },
    "payload": { "message": { "channel": "telegram", "chatId": "smoke-test", "text": "hello", "from": { "id": "smoke-tester", "isBot": false } } }
  },
  "bindings": {
    "credentials": [{ "envVar": "TELEGRAM_CREDENTIALS_PATH", "name": "telegram" }]
  }
}
```

`smokeInput` should look like a real production input. If the relevant
provider has captured a sample at
`trigger-providers/<name>/sample-events/<eventType>.json`, use that.

## Credentials

Live at `<workspace>/config/credentials/<service>.json` as plain JSON.
Declare what the artifact needs in `manifest.bindings.credentials`. The
runtime sets `<NAME>_CREDENTIALS_PATH`; the artifact does
`fs.readFileSync` and parses.

```js
const creds = JSON.parse(readFileSync(process.env.ZENDESK_CREDENTIALS_PATH, "utf8"));
// creds.subdomain, creds.email, creds.token  -- whatever the operator wrote
```

If a credential file is missing, stop and tell the build chat — the
chat collects from the operator via `user_prompt secret`. Don't collect
secrets from inside the worker.

### Common service / credential names

These are the names the rest of the stack already uses. Reuse them so
the build chat and provider artifacts find the same files:

| Service                                  | Credentials file                              | Env var                                    |
|------------------------------------------|-----------------------------------------------|--------------------------------------------|
| Telegram bot                             | `telegram.json` (`{ botToken }`)              | `TELEGRAM_CREDENTIALS_PATH`                |
| IMAP mailbox (Gmail, Fastmail, ...)      | `imap.json` (`{ host, port, secure, user, pass }`) | `IMAP_CREDENTIALS_PATH`                |
| SMTP outbound (direct from artifact)     | `smtp.json` (`{ host, port, secure, user, pass, from }`) | `SMTP_CREDENTIALS_PATH`            |
| Zendesk / Stripe / GitHub / Notion / ... | `<service>.json` whatever shape the operator filled in | `<SERVICE>_CREDENTIALS_PATH`        |

For email specifically: inbound monitoring (channel.message events)
flows through the email channel plugin; direct outbound from the
artifact (IMAP APPEND-to-Drafts, raw SMTP) uses the credential files
above. Don't write a draft "via channel_send" — channel_send is for
gateway-level sends. Drafts and direct sends are artifact code with
its own IMAP/SMTP client and creds path.

## Per-channel reference docs

When the operator's flow targets a specific channel, read the matching
reference doc before writing the artifact — it documents the message
envelope shape, available trigger filters, outbound options, gotchas,
and a known-good manifest skeleton for that channel.

| Channel  | Doc                                  |
|----------|--------------------------------------|
| Email    | `references/channels/email.md`       |

(More channel docs land here as they're documented. If the operator's
flow targets a channel not listed, fall back to the template that most
closely matches and the per-channel notes in
`references/templates/<template>.mjs`.)

## What the artifact must honour

- Read `EASY_FLOW_INPUT_JSON` as the input envelope (`trigger` +
  `payload`).
- Honour `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`. Top-of-file:
  ```javascript
  const SMOKE = process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1";
  ```
  Then swap real clients for stubs when `SMOKE`. `flowdown
  operator-notify` / `operator-ask` already dry-run inside the runtime
  under this flag.
- Call `flowdown result --json '{...}'` exactly once on success.
- Exit non-zero on failure (`process.exitCode = 1`). Log the reason
  with `flowdown log --level error` *and* `console.error` so it shows
  up in smoke output.
- For long loops: `flowdown heartbeat` periodically and honour
  `stopRequested === true`; `flowdown progress` for visible progress;
  `flowdown status` at phase boundaries.

## Gotchas this system has actually hit

These are the failures that burn retry budget if you forget them. The
templates implement them all; check yours has them after editing.

- **Real `channel.message` events arrive as `<channel>:<id>` for
  `chatId`** (e.g. `"telegram:12345678"`). Use the templates'
  `stripChannelPrefix` helper before comparing to a bare id.
- **Reply to `event.chatId`**, not a hardcoded id from config. The
  trigger filter constrains which conversations can fire; the chat id
  the runtime delivers is the right destination.
- **`flowdown rpc flow.runtime.tools.call`** is the right RPC for
  platform-mediated tools (`channel_send`, `operator_notify`,
  `operator_ask`).
- **`channel_send` accepts `awaitReply: boolean` and you almost always
  want `false`.** Default it to `false` on every `channel_send`. Pass
  `true` *only* when the flow is asking a question and will WAIT for
  the operator's next inbound message on the same chat (a question
  the flow's own code consumes — not just any message that happens to
  follow). While `awaitReply` is true the platform binds the
  conversation to this flow and the main agent is muzzled there for
  ~4 hours, so a stuck `true` value silently breaks normal agent chat
  on that channel. Echo / notification / auto-reply / forward-operator
  sends are all `false`.
- **Telegram strips leading `#`** when the adapter runs Markdown
  rendering. If the flow needs a literal `#`, use the markdown-escape
  helper or a different prefix.
- **`FLOWDOWN_CLI_PATH` may be a `.mjs` file** rather than a binary.
  Use the templates' `cliCommand()` helper to invoke through
  `process.execPath` when it's a script.

## Configuration & durable state

Mini-apps accept JSON config without recompiling. Merge order: artifact
defaults, `FLOWDOWN_FLOW_CONFIG_JSON`, `FLOWDOWN_FLOW_CONFIG_PATH`,
`EASY_FLOW_INPUT_JSON.config`. Validate the merged config before doing
work.

Use SQLite under `FLOWDOWN_APP_DATA_DIR` for app-owned state (cursors,
processed source ids, retry history, idempotency keys). Don't write to
Easy's own database.

## Compilation notes

Always update `compilation-notes.md` for the current source hash BEFORE
calling `flow.build`. Use the **`flow_compilation_notes`** tool — never
raw `write` for these files. The tool takes structured input and lays
the markdown out in the canonical shape; raw `write` lets prose
paraphrases of the operator's request and invented integrations slip
in.

```
flow_compilation_notes({
  flowName: "<flow>",
  sourceHash: "<hash you computed>",
  packages: [{ name: "imapflow", why: "IMAP APPEND-to-Drafts" }, ...],
  credentials: [{ name: "imap.json", why: "Gmail login for drafts" }],
  samples: ["sample-events/channel.message.json"],
  decisions: [
    "Send route: append to operator's Gmail Drafts via IMAP, never SMTP",
    "Filter: subject contains 'test' case-insensitive"
  ],
  pitfalls: [
    { kind: "safe_to_heal", description: "Wrong Drafts folder name (try \\Drafts, then Drafts, INBOX/Drafts, [Gmail]/Drafts)" },
    { kind: "warn_operator", description: "Any change that would send mail automatically instead of draft-only" }
  ],
})
```

The tool requires `sourceHash`. Everything else is optional but the
more you fill in, the more useful the notes are next compile. The same
tool writes `provider-notes.md` when you pass `providerName` + `kind:
"provider"`.

Read existing notes before writing. Reuse decisions still valid for
the current source; replace what's stale. Never put raw secrets in
notes.

## Provider compiles

Same rules with these differences:

- Read `PROVIDER.md` and `provider-notes.md`
- Write `provider.mjs` only if the kind needs one (`webhook`, `poller`,
  `imap`, `listener`; `cron` and most `channel-message` don't)
- Manifest has no `triggerSubscriptions`; add a `providerEventTypes`
  array of what the provider may emit
- Emit via `flowdown rpc flow.events.emit --json '{...}'`, not
  `flowdown result`
- Provider tokens can't call `flow.runtime.callAgent`; no agent calls
  in provider artifacts

## When something is missing

- Provider not registered or inactive → stop, return the missing
  provider name to the build chat. Don't fabricate a provider, don't
  embed listener code in the flow artifact.
- Sample event not captured → stop, return to the build chat.
- Credential file missing → stop, return to the build chat with the
  service name.
- Operator-choice gap (which schedule, which addresses, etc.) → stop,
  return the question to the build chat in plain English.

The build chat owns operator conversations. The compiler writes code.
