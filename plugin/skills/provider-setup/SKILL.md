---
name: provider-setup
description: Set up a Flowdown trigger provider interactively from the operator chat — configure the connection, capture a sample event, register, and activate after explicit operator approval. Use when a flow needs to start from email, schedules, webhooks, APIs, files, queues, feeds, calendars, or any other external source.
metadata:
  openclaw:
    emoji: "\U0001F50C"
    always: false
disable-model-invocation: true
---

# Provider Setup

A *provider* is a configured connection to one external source system that
emits normalised events into Easy. One provider per source instance: one
Telegram bot, one Zendesk webhook, one IMAP mailbox, one Google News RSS
feed. Providers live in the workspace's provider list, are visible in the
Triggers / Providers UI, and can be subscribed to by every flow that wants
their events.

Use this skill when a `FLOW.md` needs to start from an external source and
the workspace doesn't yet have a matching provider in `state: "active"`.

## The rule

**Tell the operator what to do. Do not ask technical questions.**

Wrong:
> What fields does a Zendesk ticket have?
> Do you have a sample webhook payload?
> What's the API endpoint?

Right:
> OK, to set up Zendesk I'll need you to do two things in your Zendesk
> admin. Go to **Admin Center → Apps & Integrations → Webhooks → Create
> Webhook**. Paste this URL: `https://easy.local/webhook/zendesk-abc123`.
> Set the trigger to "Ticket Created". Save it. Then create one test
> ticket so I can see what the payload looks like. I'll handle the rest.

You carry the technical knowledge (your skills, web search, prior fold
memories, vendor docs, your own system map). The operator carries the
account and the click. If you don't already know how the source system
works, figure it out — do not outsource that question to the operator.

The operator's role is the things only they can do: log into accounts,
click buttons, fire one test event, name the provider, approve activation.

## Provider kinds

Pick the smallest kind that fits:

| Kind | What it does | Examples |
|---|---|---|
| `webhook` | Workspace-wide HTTP endpoint dispatches by slug. Provider validates signature, normalises payload. | Zendesk, Stripe, GitHub |
| `poller` | Generic URL + interval. Provider fetches, dedups, emits one event per new item. | Google News RSS, public REST APIs |
| `imap` | One mailbox watcher (durable cursor). Emits one event per unread message. | Support inbox, sales inbox |
| `channel-message` | Wraps an existing OpenClaw plugin channel adapter. | Telegram bot, Slack, WhatsApp, email channel |
| `cron` | Schedule. Emits at the configured time. | "Every weekday 09:00 Europe/Malta" |
| `listener` | Long-running custom process. Use only when nothing else fits. | Raw socket listeners, IMAP IDLE, exotic protocols |

Prefer `webhook` over `poller` when the source can push. Prefer `poller`
over `listener` when polling is fast enough.

For inbound chat/channel messages on operator-configured channels
(Telegram, Slack, email, WhatsApp, webchat), the existing channel adapter
already flows through `message_received`. Surface it as a
`channel-message` provider in the workspace's provider list — do not
build a custom listener for messages Easy already receives.

## Setup workflow

Five phases. The build chat owns this conversation; do not delegate to a
worker.

### 1. Determine kind and config

From the operator's request and your knowledge of the source system,
decide the kind and what configuration is needed (URL, credentials,
schedule, query, etc.).

If a provider already exists for the source the operator named, prefer
reusing it. Use `flow.providers.list` to check.

### 2. Tell the operator what to do

Give concrete, copy-paste-ready instructions. Examples:

- **Webhook**: "Paste this URL into your Zendesk admin under Webhooks
  → Create Webhook: `<the-receiver-url>`. Set the trigger to 'Ticket
  Created'."
- **Poller (RSS)**: "Send me the RSS URL you want me to watch. I'll
  poll it every 10 minutes."
- **IMAP**: "Tell me the mailbox name and label, and paste the IMAP
  password into the secure box I'll show you next."

If a credential is needed, use `user_prompt` typed `secret` fields
*before* you make the operator do work in the source system. Use
`persist: { name }` so the credential survives across sessions and lives
under `~/.openclaw/credentials/user-prompt/<name>`. Reference the saved
name in the provider config (`secretRef` in the JSON config or by the
chosen credential file path).

For configurations the operator might want to choose between (which
mailbox, which channel, which Slack workspace), use `user_prompt choice`
fields rather than free-text.

### 3. Capture a sample event

Tell the operator how to fire one test event from the source. Wait for
it. Capture the payload and save it to:

```text
trigger-providers/<provider-name>/sample-events/<eventType>.json
```

If the source can't emit a real event yet (account not connected,
webhook not wired up), use a clearly-marked synthesised sample from your
knowledge of the source — and replace it with a real one as soon as the
operator can fire it.

### 4. Register and compile

Write `PROVIDER.md` (operator-facing prose plus front matter) and any
provider artifact code (`provider.mjs`) the kind needs.

Provider directory layout:

```text
trigger-providers/
  <provider-name>/
    PROVIDER.md
    provider.mjs              (when the kind needs an artifact)
    provider-notes.md
    sample-events/
      <eventType>.json
    config.json               (kind-specific settings, optional)
```

Provider names are lowercase kebab-case and unique within a workspace.
`provider.mjs` is optional — `cron` and most `channel-message` providers
don't need a custom artifact.

Then call `flow.providers.register`. For kinds that need an artifact,
this dispatches a small provider compile. The compile produces an
artifact and smoke-tests it (same single-worker pattern as flow
compiles).

### 5. Approve and activate

Explain the configuration to the operator in plain language: what the
provider watches, what events it emits, what the captured sample looks
like, any blockers from `flow.providers.approval`. Do **not** activate
on inference, on dry-run success alone, on silence, or on "looks good"
wording. Wait for an explicit operator instruction to enable / activate
/ approve.

On a clear yes, call `flow.providers.setState` with `state: "active"`.
The runtime will refuse if `flow.providers.approval` still reports any
`severity: "block"` check.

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
It does not send replies, modify tickets, or call any Zendesk write APIs.
```

### Required front matter

- `name` — matches the directory name
- `kind` — `webhook`, `poller`, `imap`, `channel-message`, `cron`, or `listener`
- `state` — start every new provider in `draft`
- `description` — operator-facing sentence; what the provider watches
  and what events it emits
- `eventTypes` — list of event type strings the provider may emit

### Optional front matter

- `configPath` — workspace-relative path to provider config JSON
- `configDescription` — operator-facing description of the configured
  source set
- `allowedHosts` — network destinations the provider may contact
- `rateLimit` — event and run-start ceilings
- `artifact` — command/args/cwd/env for a provider artifact
- `signature` — webhook signature requirements
- `schedule` — cron schedule for `cron` kind
- `bindings.credentials` — names of credential files the provider reads

`description` must be operator-facing prose. It must not mention
cursors, polling internals, JSON payload shapes, tokens, or
implementation details.

`description` should describe the provider's *capability*, not a single
flow. A reusable Telegram bot provider should say what bot it watches,
not that it exists for one specific flow.

## Start from a template

Every provider compile that needs an artifact begins by copying the
closest matching reference template from `references/templates/` and
adapting it. **Do not write provider artifacts from scratch.** The
templates encode every gotcha learned the hard way (signature
verification timing-safe compare, dedup keys, provider state
persistence, smoke env var stubbing, etc.).

| Template | When to use |
|---|---|
| `references/templates/poller.mjs` | URL/RSS/feed polling at fixed interval |
| `references/templates/webhook.mjs` | HTTP endpoint receiving signed webhooks (Zendesk, Stripe, GitHub) |
| `references/templates/imap-mailbox.mjs` | IMAP mailbox watcher emitting `channel.message:email` events |

Read the template you're starting from in full. The constants and
`// ----- adapt these -----` blocks are the intended edit points;
everything else is shared boilerplate.

For `cron` providers, no artifact is needed — the runtime owns the
schedule. For `channel-message` providers (existing OpenClaw plugin
adapters surfaced as Flowdown providers), no artifact is needed — the
adapter already emits events through `message_received`.

## Provider artifacts

When the kind needs an artifact (`webhook`, `poller`, `imap`,
`listener`), the artifact follows the same v3 rules as flow artifacts:

- direct npm/library use for external API calls (no platform-mediated
  tool catalogue)
- read credentials from `process.env.<NAME>_CREDENTIALS_PATH` files (or
  the workspace's shared credentials directory)
- use the narrow `flowdown` CLI only for platform-mediated operations
- emit normalised events through `flowdown rpc flow.events.emit`
- use `flow.providerState.{get,set,delete}` for durable provider-owned
  state (typically polling cursors, dedup keys, nonce caches)
- honour smoke env vars (`FLOWDOWN_TEST_MODE`,
  `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS`) — dry-run real external
  calls during smoke

A typical webhook provider:

```javascript
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const SMOKE = process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1";
const FLOWDOWN_CLI = process.env.FLOWDOWN_CLI_PATH ?? "flowdown";
const creds = JSON.parse(fs.readFileSync(process.env.ZENDESK_CREDENTIALS_PATH, "utf8"));
const port = Number(process.env.PROVIDER_PORT ?? 0);

http.createServer(async (req, res) => {
  const body = await readBody(req);
  if (!verifyZendeskSignature(req.headers, body, creds.signingSecret)) {
    res.statusCode = 401; res.end(); return;
  }
  const ticket = JSON.parse(body);
  execFileSync(FLOWDOWN_CLI, [
    "rpc", "flow.events.emit", "--json", JSON.stringify({
      providerId: process.env.FLOWDOWN_PROVIDER_ID,
      type: "zendesk.ticket.created",
      payload: { ticket },
      dedupeKey: `zendesk:ticket:${ticket.id}`,
    }),
  ]);
  res.statusCode = 200; res.end();
}).listen(port);
```

Direct `crypto`/`http`/`fs` use, plain credential file read, only one
platform call (`flow.events.emit`).

Provider artifacts run with provider-scoped environment, not flow-run
environment:

| Variable | Meaning |
|---|---|
| `FLOWDOWN_PROVIDER_ID` | Provider id assigned by Easy. |
| `FLOWDOWN_PROVIDER_NAME` | Provider name from `PROVIDER.md`. |
| `EASY_WORKSPACE_ID` | Workspace id. |
| `FLOWDOWN_RUNTIME_ENDPOINT` | Local bridge or gateway HTTP endpoint. |
| `FLOWDOWN_PROVIDER_GRANT` | Provider-scoped grant. |
| `FLOWDOWN_CLI_PATH` | Preferred path to the `flowdown` CLI. |
| `FLOWDOWN_DEBUG` | Enables debug logging. |

## Provider notes

`provider-notes.md` is the provider's compiler memory across recompiles.
Same convention as `compilation-notes.md` for flows. Records:

- the source system and account configured
- which npm package or HTTP API the artifact uses
- which credential files the artifact reads (by name only)
- captured sample event paths
- decisions reusable by the next compile (signature scheme, polling
  interval, dedup key shape, operator-specific quirks)

Notes must not contain raw secrets.

## Security rules

These are mandatory:

1. New providers start in `draft`.
2. Draft providers may produce sample events but must not start real
   flow runs.
3. Only the operator can promote a provider to `active`. No agent
   self-promotion. No activation from inference, silence, or "looks
   good" wording.
4. Declare every credential under `bindings.credentials` (or
   front-matter `requiredCredentials`).
5. Declare every network destination under `allowedHosts` where the
   runtime supports enforcement.
6. Never log secrets.
7. Never pass secrets in emitted events.
8. Use the smallest credential scope possible.
9. Respect source rate limits.
10. Emit sanitised event payloads only.
11. Fail closed on auth, signature, or validation errors.
12. Support clean shutdown for long-running listener kinds.

## Useful runtime methods

- `flow.providers.list` — list providers in a workspace
- `flow.providers.get` — fetch one provider
- `flow.providers.register` — register a new provider (or refresh from
  workspace files)
- `flow.providers.approval` — readiness / approval summary
- `flow.providers.setState` — change state (`draft` → `active` /
  `disabled`); refuses `active` while approval has `severity: "block"`
- `flow.providers.start` / `stop` / `restart` — control provider
  artifacts
- `flow.providers.events` — list events emitted by a provider
- `flow.providers.sample` — run a draft provider once for sample
  collection
- `flow.events.list` — inspect event audit entries

## Activation checklist

Before activating a provider:

- Provider is in `draft`.
- `PROVIDER.md` has a clear non-technical `description`.
- Event types are declared.
- Required credentials and scopes are declared.
- Allowed hosts are declared where network access is needed.
- A real or clearly-marked synthesised sample event exists in
  `sample-events/`.
- `provider-notes.md` exists with the build decisions documented.
- Sample events do not contain secrets.
- For provider artifacts: smoke ran clean.
- The operator has explicitly said "yes, activate".

If a hard blocker remains, fix it or explain it. Do not activate.

## Handoff

When setup is complete, report to the operator:

- the provider name and what it watches
- the event types it emits
- whether it is now `active`
- whether any flow currently subscribes to its events (or that none do
  yet — flows can subscribe later by compiling against this provider)
- what will happen the next time the external event fires

Then return to whatever the operator originally asked for. If the whole
reason this provider exists is so a flow can subscribe, hand back to
`flowdown-compile` to compile that flow.

## Do not

- Do not put provider code, JSON trigger declarations, cron syntax, API
  payloads, credentials, queues, cursors, state hashes, or polling
  details into `FLOW.md`.
- Do not hand-write provider code when the LLM can author it from the
  source description.
- Do not activate from inference, silence, dry-run success alone, or
  "looks good" wording.
- Do not silently change a provider's watched sources at runtime based
  on which flows exist.
- Do not create a provider per flow when an existing provider can serve
  the same event stream — one Zendesk webhook serves every flow that
  wants Zendesk ticket events.
- Do not ask the operator to write provider code or explain payload
  shapes; figure those out yourself from your skills, web search, or the
  captured sample.
- Do not embed listener code in the flow artifact when a provider can
  do the listening.
