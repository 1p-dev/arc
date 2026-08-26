---
name: flowdown-compiler-triggers
description: Choose and register secure external-service triggers for Flowdown. Load when a flow uses a generic named webhook, provider-backed webhook, polling, or another authenticated event source.
color: indigo
emoji: "🪝"
disable-model-invocation: true
metadata:
  openclaw:
    emoji: "🪝"
---

# External-service triggers

A clock is not an external service. A scheduled flow declares one manifest row, `{ "kind": "cron", "schedule": "<five-field cron>", "timezone": "<IANA name>" }`, registers active on acceptance and skips readiness entirely. Until a build is accepted, the source's schedule sentence alone registers a plain-text row that lists disabled with `lastError` starting `no_build:` and refuses to enable or fire; the accepted row replaces it.

Prefer webhooks when the service supports them. Use polling only when webhooks are unavailable or the operator chooses it for a recorded reason.

The gateway owns authentication, replay protection, rate limits and request-size limits. Generated code receives only a validated event and uses `rt.credentials` for later provider calls. Never put a signing secret, broker capability, raw credential environment variable or credential file in generated code, notes, logs or emitted events.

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

`requireAuth` is `hmac` when a valid gateway vault reference backs signature verification, otherwise `path` for a path-capability route. Generic named-webhook activation does not support bearer authentication. If the flow needs to interpret a payload field such as `X-GitHub-Event`, validate it as untrusted business input inside the artifact; do not call it provider-certified scope.

### Provider-backed webhook

Use a provider runtime or adapter when activation must certify an exact provider identity and event set. Its subscription carries an exact non-wildcard `providerId` and exact non-wildcard provider event types, and the trusted runtime enforces those values before dispatch. The readiness contract repeats the same provider ID and event set.

A generic route with `providerId`, or a provider/event-scoped subscription that is reachable only through the generic route, fails activation and is ignored at dispatch even if an older row is already active. Move it to the provider-backed runtime or narrow it honestly to the generic contract.

Repository, organisation, tenant and installation access remain provider-registration policy. Record the narrow non-secret scope and stable registration ID; if the gateway cannot verify that scope, readiness stays `unknown` rather than guessing.

## Registration

Query the service before creating anything and update an existing matching endpoint when possible. Common APIs include Zendesk webhooks plus event-routing triggers, Stripe `/v1/webhook_endpoints`, and GitHub `/repos/:owner/:repo/hooks`.

If registration cannot be automated, give the operator the endpoint and exact event choices, then wait for confirmation in build chat. Prebuild may proceed only under the disabled-trigger contract defined by `flowdown-compiler-preflight`; activation remains blocked until the registration and authentication checks pass.

Record returned registration IDs and cleanup instructions in `compilation-notes.md`. Store any returned signing secret through secure capture, never in the notes.

```yaml
external-webhook-registration:
  service: <service>
  transport: generic-named | provider-runtime | polling
  endpoint-name: <exact gateway route name or provider subscription name>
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

When delivery is missing, inspect bounded gateway evidence before considering a wider fault: external registration response, route/auth rejection, named-route observation, provider-runtime dispatch, trigger match and attributed run. Until evidence identifies the precise mechanism, say it *might* be a platform issue. Once known, name that mechanism; never state the generic platform-issue label as fact.
