---
name: provider-setup
description: Set up a Flowdown trigger provider interactively from the operator chat — configure the connection, capture a sample event, register, and activate after explicit operator approval. Use when a flow needs to start from email, schedules, webhooks, APIs, files, queues, feeds, calendars, or any other external source.
metadata:
  player-one:
    emoji: "\U0001F50C"
    always: false
    summary: "Setting up a Flowdown trigger provider from the operator chat: connecting an external source (email, webhook, API, feed, calendar), capturing a sample event, then activating after approval. When a flow must start from a source not yet registered; a provider that does not fire is `trigger-debugging`."
disable-model-invocation: true
---

# Provider Setup

A *provider* is a configured connection to one external source. One per
source instance: one Telegram bot, one Zendesk webhook, one IMAP
mailbox, one RSS feed. Providers live in the workspace's provider list
and can be subscribed to by every flow that wants their events.

Use this when a flow needs an external source that isn't already
registered as a provider in `state: "active"`.

## Goal

Walk the operator through connecting their account to Player One. They might
not know what an API key is, where their service's admin panel is, or
how webhooks work. Give them the clicks. You carry the technical
knowledge — they carry the account and the click. Expect to iterate.

## The rule — tell, don't ask

You don't ask the operator technical questions. You tell them what to
do. Full operator-language rules in `flowdown-compiler-system`; the
provider-setup-specific shape is:

Wrong:
> What fields does a Zendesk ticket have?
> Do you have a sample webhook payload?
> What's the API endpoint?

Right:
> To set up Zendesk, do these two things in your Zendesk admin:
> 1. Open **Admin Center → Apps & Integrations → Webhooks → Create
>    Webhook** and paste this URL: `https://player-one.local/webhook/zendesk-abc123`.
> 2. Set the trigger to "Ticket Created" and save.
>
> Then create one test ticket so I can see what comes through.

The operator's role is what only they can do: log in, click, fire one
test event, name the connection, approve it. If you don't already know
how the source system works, look it up — vendor docs, your own
skills, web search. Don't outsource that question to the operator.

## Pick the kind

| Kind | What it does | Examples |
|---|---|---|
| `webhook` | Workspace-wide HTTP endpoint, signature-verified | Zendesk, Stripe, GitHub |
| `poller` | URL + interval; dedup; emit one event per new item | RSS, public REST |
| `imap` | Mailbox watcher with durable cursor | Support inbox, sales inbox |
| `channel-message` | Wraps an existing Player One channel adapter | Telegram bot, Slack, WhatsApp, email channel |
| `cron` | Runtime-owned schedule | "Every weekday 09:00 Europe/Malta" |
| `listener` | Long-running custom process — last resort | IMAP IDLE, raw sockets |

Prefer `webhook` over `poller` when the source can push. Prefer
`poller` over `listener` when polling is fast enough. For inbound
operator-channel messages (Telegram, Slack, WhatsApp, email channel),
the channel adapter already emits — surface it as a `channel-message`
provider, don't write a custom listener.

If a provider already exists for what the operator named, reuse it.
Check `flow.providers.list`.

## Workflow

### 1. Decide kind and config

From the operator's request and your knowledge of the source, decide
the kind and what configuration is needed (URL, credentials, schedule,
query, etc.).

### 2. Tell the operator what to do

Concrete, copy-pasteable instructions in plain English.

If a credential is needed, ask with a `secret` field in a `form` card *before* sending the operator into the source admin (so they have it to paste). Use `persist` with a stable name and searchable metadata so the credential survives in the encrypted vault. The creating agent has immediate access in the current project; assign another target once only if needed, then prepare an exact provider binding for the destination and operations. Binding preparation is enforcement, not another operator approval. Store only that binding ID in `credentialBindings`.

For "which mailbox / which channel / which Slack workspace" choices, ask with a card from the `one-tap` or `pick-one` recipe (or a `ChoicePicker` in a form) with the actual options, not free-text.

### 3. Capture a sample event

Tell the operator how to fire one test event. Wait for it. Save the
payload to:

```text
trigger-providers/<provider-name>/sample-events/<eventType>.json
```

If the source can't emit a real event yet, use a clearly-marked
synthesised sample from your knowledge — replace with a real one as
soon as the operator can fire it.

### 4. Register and (if needed) compile

Write `PROVIDER.md` and any artifact code. Provider names are
lowercase kebab-case, unique within the workspace.

```text
trigger-providers/<provider-name>/
  PROVIDER.md
  provider.mjs           (only when the kind needs an artifact)
  provider-notes.md
  sample-events/<eventType>.json
  config.json            (kind-specific settings, optional)
```

`cron`, `webhook` and most `channel-message` providers don't need a
custom artifact. Use the gateway-managed webhook endpoint so signature,
CIDR and replay checks stay in the trusted runtime. Use an existing Player One
email channel for IMAP. A custom listener or non-HTTP credential needs a
named broker adapter before compilation.

For a `poller`, start from `references/templates/poller.mjs`. Public
sources may use normal `fetch`; authenticated HTTP calls use
`flow.provider.credentials.use` with a name from `credentialBindings`.
The provider receives only binding names and expiry metadata. It never
receives a credential file, raw key environment variable, vault value or
broker capability. Emit via `flowdown rpc flow.events.emit` and persist
provider-owned state via `flow.providerState.{get,set,delete}`.

Then call `flow.providers.register`. For artifact-bearing kinds this
dispatches a small provider compile (same single-worker pattern as
flow compile).

### 5. Approve and activate

Explain what the provider watches, what events it emits, and the
captured sample, in plain language. Call `flow.providers.approval` —
fix any `severity: "block"` checks before going further.

Wait for explicit operator yes. No activating on inference, silence,
or "looks good". On a clear yes, `flow.providers.setState` →
`active`.

## PROVIDER.md

Front matter plus operator-facing prose:

```markdown
---
name: zendesk-webhook-default
kind: webhook
state: draft
description: Watches your Zendesk account for new tickets and emits a `zendesk.ticket.created` event for each one.
configPath: trigger-providers/zendesk-webhook-default/config.json
configDescription: Receives webhooks from your Zendesk admin (subdomain `acme.zendesk.com`) for the "Ticket Created" trigger.
eventTypes:
  - zendesk.ticket.created
allowedHosts:
  - acme.zendesk.com
rateLimit:
  maxEventsPerMinute: 60
  maxRunsPerMinute: 20
---

# Zendesk Webhook (default)

Receives ticket events from your Zendesk account.

## Operator review notes

Read-only on the Zendesk side; this provider only receives notifications.
```

Required: `name` (matches dir), `kind`, `state` (start in `draft`),
`description` (operator-facing — what it watches and what it emits, no
implementation jargon), `eventTypes`.

Optional: `projectId`, `configPath`, `configDescription`, `allowedHosts`,
`rateLimit`, `artifact`, `signature`, `schedule`, `credentialBindings`.

An authenticated provider declares exact broker bindings at the top level so the provider manifest parser can preserve them:

```yaml
credentialBindings:
  - name: zendesk
    bindingId: binding_...
    consumer: flow-provider:zendesk
    purpose: poll ticket updates
```

`description` describes the provider's *capability*, not a single
flow. A reusable Telegram bot provider says what bot it watches, not
that it exists for one specific flow.

## Security rules (mandatory)

1. New providers start in `draft`. Draft providers may emit sample
   events but must not start real flow runs.
2. Only the operator promotes to `active`. No self-promotion, no
   inference, no "looks good".
3. Declare every broker binding under `credentialBindings`; never declare a credential value or path.
4. Declare every network destination under `allowedHosts`.
5. Never log secrets, never pass secrets in emitted payloads.
6. Smallest credential scope possible.
7. Respect source rate limits.
8. Fail closed on auth / signature / validation errors.
9. Listener kinds support clean shutdown.

## Useful runtime methods

- `flow.providers.list` / `.get` — list / fetch
- `flow.providers.register` — register or refresh from workspace files
- `flow.providers.approval` — readiness check
- `flow.providers.setState` — `draft` → `active` / `disabled` (refuses
  `active` while approval has a `block`)
- `flow.providers.start` / `.stop` / `.restart` — control artifacts
- `flow.providers.sample` — run a draft once for sample collection
- `flow.providers.events` / `flow.events.list` — inspect event audit

## Activation checklist

Before flipping to `active`:

- Provider is `draft`
- `PROVIDER.md` description is non-technical
- Event types declared
- Credentials + scopes declared, allowed hosts declared
- Sample event captured (real or clearly-marked synthesised)
- `provider-notes.md` exists with build decisions
- Sample events contain no secrets
- For artifact kinds: smoke passed
- Operator has explicitly said yes

If a hard blocker remains, fix it or explain it. Do not activate.

## Handoff

When setup is done, tell the operator: provider name, what it
watches, event types, current state, whether any flow currently
subscribes (or that flows can subscribe later), and what happens next
time the external event fires.

If the whole reason this provider exists is so a flow can subscribe,
hand back to `flowdown-compile` to compile that flow.
