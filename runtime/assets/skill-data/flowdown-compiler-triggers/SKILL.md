---
name: flowdown-compiler-triggers
description: Declare and register Flowdown trigger subscription rows. Load when a flow uses a generic named webhook, provider-backed webhook, polling, another authenticated event source, or an inbound channel message the flow may observe or own, and route with a model or on its own.
color: indigo
emoji: "🪝"
disable-model-invocation: true
metadata:
  player-one:
    emoji: "🪝"
---

# Trigger declarations

A clock is not an external service. A scheduled flow declares one manifest row, `{ "kind": "cron", "schedule": "<five-field cron>", "timezone": "<IANA name>" }`, registers active on acceptance and skips readiness entirely. Until a build is accepted, the source's schedule sentence alone registers a plain-text row that lists disabled with `lastError` starting `no_build:` and refuses to enable or fire; the accepted row replaces it.

Prefer webhooks when the service supports them. Use polling only when webhooks are unavailable or the operator chooses it for a recorded reason.

The runtime owns authentication, replay protection, rate limits and request-size limits. Generated code receives only a validated event and uses `rt.credentials` for later provider calls. Never put a signing secret, broker capability, raw credential environment variable or credential file in generated code, notes, logs or emitted events.

## Inbound channel messages: observe or handle

A `channel.message` subscription row in `manifest.triggerSubscriptions` carries `handling` as a sibling of `filter`. `filter` decides which messages match; `handling` decides what the match does with the message.

- `"observe"` is the default: the flow runs on the matching message and the agent still gets its turn in the per-sender chat.
- `"handle"`: the flow owns the message. It is claimed in the `inbound_claim` step, so no agent turn is made and no per-sender chat is created; the flow runs exactly as it does under observe.

```jsonc
{
  "type": "event",
  "eventType": "channel.message",
  "channel": "email",
  "filter": { "source": "channel", "channel": "email", "accountId": "support", "from": ["alice@example.com"], "messageType": "text" },
  "handling": "handle"
}
```

The claim uses the same matcher the dispatcher uses (channel, accountId, chatId, messageType, from, text, textRegex), evaluated synchronously before dispatch. If two subscriptions match one message and any one of them handles, the message is claimed and the observing ones still run.

A value that is neither is refused when the build is accepted, naming the two it takes. At dispatch an unrecognised value reads as observe.

## Inbound routing: conversation or deterministic

The same row carries `inbound.routing`, and it answers a different question. `handling` decides who else gets the message; `inbound.routing` decides whether the flow needs a model to route it.

Every inbound flow reads its message through `normaliseInbound`, and build acceptance refuses one that walks the raw payload instead. That is not negotiable and has no declaration: envelope shapes differ per channel and move under a flow that parses them itself.

The router is the separable half.

- `"conversation"` is the default, and what every row written before this field means: the flow reads what a person wrote and answers it, so acceptance requires a schema-constrained `AgentConversation` and refuses if/else or regex over the text.
- `"deterministic"`: the flow decides on normalised fields alone. Acceptance does not ask for the router, because there is nothing for it to read.

```jsonc
{
  "type": "event",
  "eventType": "channel.message",
  "channel": "email",
  "filter": { "source": "channel", "channel": "email", "accountId": "receipts", "messageType": "text" },
  "handling": "handle",
  "inbound": { "routing": "deterministic" }
}
```

Declare `deterministic` for a flow that records, forwards, files, filters on normalised fields, or claims a message for a machine. Leave it alone the moment a person's words decide what happens next, including a flow that answers only sometimes: the words are exactly what the router exists to read, and a regex over a human sentence is the defect this rule was written for.

A value that is neither is refused when the build is accepted, naming the two it takes. An unrecognised value otherwise reads as `conversation`, so the gate fails towards asking for the router rather than away from it.

A flow with several `channel.message` rows relaxes only when every one of them is deterministic. One conversational row means human sentences arrive whoever else fires.

The reference flows are `inbound-owned` (deterministic: claims a receipts address and files what arrives) and `approval-request` (conversational: reads a human message, classifies it, asks for approval).

The claim logs `[flowdown] evt=inbound-claimed channel=<channel> account=<accountId> flow=<flowName> subscription=<id>`.

### The failure mode

A handling subscription whose filter is wider than intended silences the agent for every message it matches, and because the flow does run the channel still looks healthy. Nothing errors and no run fails, so the only symptom is the operator saying the agent has gone quiet on that mailbox or chat. Give a handling row the narrowest filter that still covers what the flow is meant to own, and leave every other subscription on observe.

### A changed declaration is a different trigger

A subscription id is a hash over its declaration, and the declaration is the manifest trigger row spread whole. A row that gains `handling` or `inbound` therefore hashes to a different id, registers as a new subscription in the staged `disabled` state, and does not inherit the old row's `active` state: the flow stops firing until the trigger is activated again through activation readiness. Say so when adding either to a live flow.

A row that carries neither hashes to exactly what it always hashed to, so it keeps its id and its enabled or disabled state across a roll.

### What happens to a message no flow claimed

That is the account's setting rather than the flow's: `channels.<channel>.accounts.<accountId>.inbound.unclaimed` is `"agent"` (the default) or `"none"`, with `channels.<channel>.inbound.unclaimed` as the channel-wide fallback, and an unrecognised value reads as `agent`. `none` means no agent turn and no chat, while observers still fire so observing flows still run.

It belongs to the operator, so surface it rather than compiling around it. The owner-only `channel_inbound` tool reads and writes it, and `communication` carries the full account from the channel side. Email accounts also carry pre-filters that run before any flow and before the claim; `flowdown-compiler-email-channel` owns those, and `trigger-debugging` owns a message that went missing.

## Choose the real ingress boundary

There are two distinct webhook paths. Do not describe one as proving guarantees owned by the other.

### Generic named webhook

The generic `/webhooks/:name` route can enforce only:

- the exact single-segment webhook name;
- path capability or gateway-managed HMAC authentication;
- the route's body, content-type and request limits.

It cannot establish a trusted provider identity or provider event type from arbitrary request JSON or headers. Its Flowdown subscription therefore has no `providerId`, uses exact name matching and exposes only wildcard external event scope. Its readiness contract uses:

```jsonc
{
  "id": "named-webhook",
  "kind": "webhook",
  "name": "<exact route name>",
  "expectedEventTypes": ["*"],
  "requireAuth": "hmac"
}
```

`requireAuth` is `hmac` when a valid runtime vault reference backs signature verification, otherwise `path` for a path-capability route. Generic named-webhook activation does not support bearer authentication. If the flow needs to interpret a payload field such as `X-GitHub-Event`, validate it as untrusted business input inside the artifact; do not call it provider-certified scope.

### Provider-backed webhook

Use a provider runtime or adapter when activation must certify an exact provider identity and event set. Its subscription carries an exact non-wildcard `providerId` and exact non-wildcard provider event types, and the trusted runtime enforces those values before dispatch. The readiness contract repeats the same provider ID and event set.

A generic route with `providerId`, or a provider/event-scoped subscription that is reachable only through the generic route, fails activation and is ignored at dispatch even if an older row is already active. Move it to the provider-backed runtime or narrow it honestly to the generic contract.

Repository, organisation, tenant and installation access remain provider-registration policy. Record the narrow non-secret scope and stable registration ID; if the runtime cannot verify that scope, readiness stays `unknown` rather than guessing.

## Registration

Query the service before creating anything and update an existing matching endpoint when possible. Common APIs include Zendesk webhooks plus event-routing triggers, Stripe `/v1/webhook_endpoints`, and GitHub `/repos/:owner/:repo/hooks`.

If registration cannot be automated, give the operator the endpoint and exact event choices, then wait for confirmation in build chat. Prebuild may proceed only under the disabled-trigger contract defined by `flowdown-compiler-preflight`; activation remains blocked until the registration and authentication checks pass.

Record returned registration IDs and cleanup instructions in `compilation-notes.md`. Store any returned signing secret through secure capture, never in the notes.

```yaml
external-webhook-registration:
  service: <service>
  transport: generic-named | provider-runtime | polling
  endpoint-name: <exact runtime route name or provider subscription name>
  provider-id: <trusted provider id or null>
  events: [<exact event or *>]
  auth: path | hmac | provider-verifier
  source-scope: <repository, organisation, tenant or installation; no secrets>
  registration-ids: [<id>]
  operator-confirmed-at: <ISO timestamp or null>
  notes: <idempotency or polling reason; no secrets>
```

## Readiness and diagnostics

Pass the exact webhook contract to `flowdown_check_readiness` during the operator-chat prebuild and again for post-build activation as directed by `flowdown-compiler-preflight`. An accepted artifact, a capability flag and a synthetic local POST each prove only part of the route.

When delivery is missing, inspect bounded runtime evidence before considering a wider fault: external registration response, route/auth rejection, named-route observation, provider-runtime dispatch, trigger match and attributed run. Until evidence identifies the precise mechanism, say it *might* be a platform issue. Once known, name that mechanism; never state the generic platform-issue label as fact.
