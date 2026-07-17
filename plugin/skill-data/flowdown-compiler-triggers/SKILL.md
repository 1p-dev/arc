---
name: flowdown-compiler-triggers
description: Choose and register secure external-service triggers for Flowdown. Load when a flow uses webhooks, polling or another authenticated event source.
color: indigo
emoji: "🪝"
disable-model-invocation: true
metadata:
  openclaw:
    emoji: "🪝"
---

# External-service triggers

Prefer webhooks when the service supports them. Use the gateway-managed
webhook endpoint so signature, CIDR, replay and rate-limit checks remain
outside generated code. Use polling only when webhooks are unavailable or
the operator chooses it for a recorded reason.

Authenticated setup and polling must use an approved, exact vault broker
binding. Give the compile worker the normal command plus its separate
`vaultBinding`; give a provider only a `credentialBindings` name and expiry.
Never put a credential, broker capability, environment variable or credential
file in generated code, shell, notes, logs or emitted events.

For programmatic registration:

- Query the service before creating anything and update an existing matching
  endpoint when possible.
- Zendesk needs both a webhook and event-routing triggers.
- Stripe uses `/v1/webhook_endpoints`.
- GitHub uses `/repos/:owner/:repo/hooks`.
- Record returned registration IDs and cleanup instructions in
  `compilation-notes.md`. Store any returned signing secret through secure
  capture, never in the notes.

If registration cannot be automated, give the operator the endpoint and event
choices, then wait for confirmation. Compilation is incomplete until the
external service is registered or polling has an explicit reason.

Record this compact block:

```yaml
external-webhook-registration:
  service: <service>
  path: programmatic | manual | polling
  endpoint-url: <gateway-managed endpoint>
  events: [<event>]
  registration-ids: [<id>]
  operator-confirmed-at: <ISO timestamp or null>
  notes: <idempotency or polling reason; no secrets>
```
