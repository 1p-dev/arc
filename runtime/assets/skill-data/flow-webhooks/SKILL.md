---
name: flow-webhooks
description: "Inbound webhooks for flow runs — register a one-shot URL from inside an artifact, hand it to an external service (Stripe, GitHub, Twilio, an internal microservice), wait for the callback, resume the flow. Use when: a flow needs to call an outside service that promises to call back, when authoring a `webhook-then-approve`-shaped flow, when checking whether webhooks are available on this runtime, or when debugging why a registered webhook never fired."
metadata:
  player-one:
    emoji: "🪝"
disable-model-invocation: true
---

# Flow Webhooks

How flow runs receive inbound HTTP from external services.

This is a different concept from the `webhooks` skill (which covers Arc's persistent agent-action hooks at `/hooks/<name>`). Flow webhooks live at `/webhooks/{name}`, are **per-run and one-shot**, and are minted from inside an artifact rather than configured by the operator. Use this skill when a flow needs an external system to call back into it.

## Mental model

```
Flow artifact                                       External service (Stripe, etc.)
       │
       ├─ rt.webhook.register({expiryMs}) ────────► returns {url, name, correlationId}
       │
       ├─ POST that url to the external service ──► Stripe stores the callback target
       │
       ├─ rt.await({kind:"webhook", correlationId})
       │   (artifact suspends, exits 0)
       │
       │                                  ┌─────── External service POSTs to the url
       │                                  ▼
       │                         /webhooks/<name> arrives at the gateway
       │                         Plugin handler:
       │                           - looks up the registration row
       │                           - publishes webhook.fired event
       │                           - revokes (one-shot) + returns 200 OK
       │
       ├─ Dispatcher matches the event to the wait
       │
       ├─ Artifact resumes; rt.input.event.payload contains
       │   {bodyRaw, bodyParsed, headers, sourceIp, ...}
       │
       └─ Per-provider verification (Stripe-Signature, X-Hub-Signature, etc.)
           happens IN the artifact — every provider signs differently.
```

The URL is `${PLAYER_ONE_PUBLIC_URL}/webhooks/{name}`. `name` is a 22-char URL-safe random token; the URL itself is unguessable, so the path acts as the secret. Anyone who has the URL can deliver one callback. Default expiry is whatever the artifact passes; hard-capped to 24h.

## Is the feature available?

Webhooks need the runtime to know its own externally-reachable URL. If the operator has not set `PLAYER_ONE_PUBLIC_URL`, registration returns a structured failure rather than throwing, and the gateway logs one warning at boot (look for `[runtime] feature "webhooks" is unavailable`).

To check from any context:

```js
const { capabilities } = await gateway.request("flow.runtime.capabilities");
if (!capabilities.webhooks.available) {
  // capabilities.webhooks.reason explains what the operator needs to do
}
```

The compiler-worker skill (`flowdown-compiler-node`) checks this BEFORE picking the the `approval-request` reference (webhook-wait) template; if unavailable it refuses to compile and tells the operator what env var to set.

## Using webhooks from inside an artifact

```js
// Trigger handler:
const reg = await rt.webhook.register({ expiryMs: 600_000 });
if (!reg.ok) {
  // reg.error: "feature_unavailable" | "invalid_input" | "name_in_use"
  // reg.reason: human-readable
  return rt.result({ data: { ok: false, outcome: "webhook_unavailable", reason: reg.reason } });
}
const { url, correlationId } = reg;

await callExternalService(url);          // hand the URL to whoever will POST back
await setStep(rt, STEP.AWAITING_WEBHOOK);
return rt.await({
  match: { kind: "webhook", correlationId },
  timeoutMs: 60_000,
});
```

```js
// Resume handler — three branches:
async function handleWebhookCallback(rt, event) {
  if (event.type === "await.timeout") {
    // The wait's own timeoutMs elapsed before the external service called back.
    return rt.result({ data: { ok: false, outcome: "webhook_timeout" } });
  }
  // event.type === "webhook.fired"
  // event.payload = { name, runId, method, path, queryString, headers,
  //                   bodyRaw, bodyParsed, sourceIp, receivedAt }
  const { bodyParsed, headers } = event.payload;
  // Per-provider verification goes here. The runtime does NOT verify
  // provider-specific signatures — it just delivers raw body + headers.
  const verified = verifyStripeSignature(headers["stripe-signature"], event.payload.bodyRaw);
  if (!verified.ok) return rt.result({ data: { ok: false, outcome: "verification_failed" } });
  // Act on bodyParsed.
}
```

### Optional registration knobs

| Field | Default | Meaning |
|---|---|---|
| `expiryMs` | required | When the registration is auto-revoked. Capped at 24h. After expiry, POSTs return 404. |
| `correlationId` | auto-minted | If you supply one, you can pass the same value to `rt.await` directly. SDK auto-mints a `wh_<uuid>` if omitted. |
| `contentTypes` | `[]` (any) | Whitelist of acceptable `Content-Type` values. `["application/json"]` rejects form-urlencoded. |
| `maxBytes` | `1_000_000` | Body size cap. Larger bodies → `413`. |
| `ipAllowlist` | none | Exact IP matches (CIDR not yet supported). Useful for Stripe's published IP ranges. |

## When the registered URL is hit

The handler runs the upstream `withResolvedWebhookRequestPipeline` middleware (rate limit, in-flight cap), then:

1. **Method check.** `GET` returns a 200 hint; non-`POST` returns 405. `POST` proceeds.
2. **Lookup.** Active registration matching `name`? Else 404.
3. **Content-type guard.** If the registration set `contentTypes`, header must match. Else 415.
4. **IP allowlist.** If set, `X-Forwarded-For` (or socket IP) must be listed. Else 403.
5. **Body read.** Streamed up to `maxBytes` with a 30s timeout. Over → 413; timeout → 408.
6. **Publish.** `webhook.fired` event onto the v4 internal bus with the full payload (raw body, parsed body if JSON, all headers, source IP, correlationId).
7. **Revoke if one-shot.** `revokedReason: "one_shot_fired"`. Bumps `fireCount` + `lastFiredAt`.
8. **Reply.** `200 {"ok":true,"name":"..."}`.

A duplicate POST after one-shot revocation gets a clean 404 — providers that retry (Stripe, etc) will re-deliver and see "this endpoint is gone", which is correct. They should treat it as success.

## Cleanup

Three ways a registration goes away:

- **One-shot fired** — handler revokes immediately on first delivery.
- **Expired** — dispatcher sweep (every 10s) marks rows whose `expiresAt` has passed.
- **Run terminated** — `revokeWebhooksForRun(runId)` revokes a run's still-active rows so a late callback can't try to wake a finished run. Nothing calls it today, so a terminated run's hooks stay open until they expire; the sweep is what closes them.

Plus the explicit `rt.webhook.revoke({name})` if the artifact wants to cancel a registration before it fires (rare).

## For non-flow consumers

The webhook system has THREE consumer kinds. Flows use the first; other plugins / agent tools / subsystems pick whichever of the other two fits.

### Consumer kind 1: flow

Flow runs are the default consumer. Two sub-modes — one-shot (artifact registers from inside via `rt.webhook.register({expiryMs})`) and persistent triggers (FLOW.md `## Trigger` compiles to a `triggerSubscription` of `eventType:"webhook.fired"`). Documented above.

### Consumer kind 2: callback (in-process function)

Other plugins register an in-process function by id, then create a subscription pointing at that id. When a POST arrives, the registry dispatches to the function. Useful for plugins that want sync handling without the bus indirection (e.g., an OAuth-callback receiver that needs to return a redirect URL based on the body).

```ts
// In plugin boot:
import {
  registerSubscription,
  registerSubscriptionCallback,
} from "player-one/plugin-sdk/player-one-flowdown";

const off = registerSubscriptionCallback("oauth-callback-handler", async ({ payload }) => {
  const { webhook } = payload;
  // Your handler. Sync or async; throws are caught and logged.
});

registerSubscription({
  eventType: "webhook.fired",
  filter: { name: "oauth-callback-prod" },
  consumer: { kind: "callback", id: "oauth-callback-handler" },
  ownerTag: "oauth-plugin",   // optional; used for bulk cleanup
});

// Hand https://${PLAYER_ONE_PUBLIC_URL}/webhooks/oauth-callback-prod
// to the OAuth provider as the redirect URI.
```

On plugin teardown / hot reload: `unregisterSubscriptionsByOwnerTag("oauth-plugin")` (DB rows) + the `off()` returned by `registerSubscriptionCallback` (in-process registry).

### Consumer kind 3: event topic (loose-coupled)

Publishes a typed event onto the v4 internal bus. Many subscribers can listen via `getInternalBus().on("runtime_v4.event", ...)` and filter by event type. Useful for fan-out scenarios (one webhook → multiple independent handlers).

```ts
import { getInternalBus, registerSubscription } from "player-one/plugin-sdk/player-one-flowdown";

registerSubscription({
  eventType: "webhook.fired",
  filter: { name: "github-events" },
  consumer: { kind: "event", topic: "github.push" },
  ownerTag: "github-fanout",
});

// Anywhere — could be in another plugin entirely:
getInternalBus().on("runtime_v4.event", ({ event }) => {
  if (event.type !== "topic.github.push") return;
  // event.payload = { trigger:{kind:"webhook",name}, webhook:{...} }
});
```

### Where the dispatch happens

The HTTP route at `/webhooks/{name}` looks up matching rows in three tables, in order:

1. `webhook_registrations` (one-shot per-run; flow-bound via correlationId)
2. `flow_trigger_state` filtered by `eventType:"webhook.fired"` (persistent flow triggers)
3. `subscription_registrations` filtered by `eventType:"webhook.fired"` (non-flow consumers; this section)

A given `name` should appear in only one table at a time, but if it doesn't, all matching consumers fire independently. The runtime returns 200 if at least one fired ok; 500 if all fired and all failed; 404 if no row matched in any table.

Files involved:
- [runtime/src/flowdown/ingress/webhook-registry.ts](../../../src/flowdown/ingress/webhook-registry.ts) — one-shot registry
- [runtime/src/flowdown/ingress/subscriptions.ts](../../../src/flowdown/ingress/subscriptions.ts) — generic consumer CRUD
- [runtime/src/flowdown/ingress/subscription-consumers.ts](../../../src/flowdown/ingress/subscription-consumers.ts) — Consumer types + callback registry + fireConsumer dispatcher
- [runtime/src/gateway/player-one-registrations/webhooks/webhookIngress.ts](../../../src/gateway/player-one-registrations/webhooks/webhookIngress.ts) — single HTTP route, three lookup branches

## Persistent webhook triggers (each POST = a new flow run)

Different shape from one-shot: the URL stays alive for as long as the flow exists, and **each delivery starts a fresh flow run** via `flow.runs.start`. This is the GitHub / Stripe / "every event from external service X" pattern. It's not a separate webhook subsystem — it's just a new TRIGGER TYPE in the existing `flow_trigger_state` plumbing that already drives channel-message and cron triggers.

How it works:

```
Operator authors FLOW.md:
  ## Trigger
  Run whenever GitHub pushes to the deploy branch on my-org/my-repo.

Compiler emits triggerSubscriptions:
  [
    { type: "event",
      eventType: "webhook.fired",
      name: "github-push",
      filter: { name: "github-push" },
      signingSecretRef: { source: "vault", provider: "player-one", id: "<item-id>" },
      signingHeader: "x-hub-signature-256",
      signingAlgorithm: "sha256" }
  ]

flow.build registers the subscription into flow_trigger_state, disabled.
Until it is activated (activation readiness, then flow_triggers_set_state)
the URL answers 404 unknown_or_expired.

Operator copies https://${PLAYER_ONE_PUBLIC_URL}/webhooks/github-push
into GitHub's webhook config. The signing item needs a `use` grant to
the trigger's `vaultPrincipalId` (see "Granting the signing secret").

Each push:
  GitHub POSTs → /webhooks/github-push
  Ingress: lookup one-shot rows? none → fall through to trigger lookup.
  Find subscription(s) where eventType="webhook.fired" + filter.name matches.
  HMAC-verify through signingSecretRef if configured.
  fireCompiledTrigger(api, subscription, {payload:{webhook:{...}}})
  → flow.runs.start with the webhook envelope as input.
```

### Authoring side (in FLOW.md)

Use the the `webhook-triggered` reference flow template. Any FLOW.md `## Trigger` of the shape "run when an HTTP request arrives at this URL" or "run when {external service} sends a {push|event|update}" picks this template. The compiler-skill's `## Manifest` → `## Trigger subscription shapes` section documents the exact `triggerSubscriptions` row shape.

### What the artifact sees

```js
rt.input.payload.webhook = {
  name,                    // path segment after /webhooks/
  headers,                 // all inbound HTTP headers (lowercased keys)
  bodyRaw,                 // string; raw body (use this for provider sig verify)
  bodyParsed,              // parsed JSON if Content-Type was application/json, else null
  sourceIp,                // client IP, X-Forwarded-For aware
  receivedAt,              // ISO timestamp
};
rt.input.trigger = { kind: "webhook", name };
```

The artifact's job: verify provider signatures (Stripe's `Stripe-Signature`, GitHub's `X-Hub-Signature-256` etc — the runtime only does basic HMAC; provider-specific schemes need the provider's library), pull the bits the business cares about, run the action.

### Cleanup

Persistent webhook triggers go away the same way other trigger subscriptions do: when the flow is removed from the workspace, or when a new `flow.build` of the same flow registers a different set of subscriptions. No separate "revoke webhook" step. There's no per-row revoke for triggers — they're owned by the flow's lifecycle.

### Distinguishing from one-shot

| | One-shot per-run | Persistent trigger |
|---|---|---|
| Author from | Inside an artifact: `await rt.webhook.register({expiryMs})` | FLOW.md `## Trigger` section |
| Lives until | First POST OR expiresAt OR run terminates | Flow is removed / next build |
| Each POST does | Wakes the artifact's open `await({kind:"webhook"})` | `flow.runs.start` for a NEW run |
| Stored in | `webhook_registrations` table | `flow_trigger_state` table |
| Fires when matched by | Dispatcher matching on correlationId | `fireCompiledTrigger` call |
| HMAC verify | Trusted provider integration | At runtime via `signingSecretRef` for simple HMAC; trusted verifier for provider-specific schemes |
| Path is the secret? | Yes (16 bytes entropy) | Yes by default, and a readable name is guessable; HMAC if configured |
| Use case | "Stripe will tell me when this charge clears" | "Every GitHub push, run the deploy flow" |

Both share `/webhooks/{name}`, the HTTP route, the capability gate, and the smoke-safety convention.

## Known limits

- **Body size up to the configured `maxBytes`.** Small payloads (under 32KB serialised) are passed to the artifact inline via `PLAYER_ONE_FLOW_INPUT_JSON`; anything larger is written to a temp file under `<State dir>/flowdown-app-data/<workspace>/<flow>/spawn-inputs/<runId>.input.<ts>.json` with `0o600` perms, and the artifact reads it via `PLAYER_ONE_FLOW_INPUT_PATH` (the SDK handles both forms transparently). 400KB payloads verified end-to-end; the practical ceiling is the configured `maxBytes` (default 1MB) and the reverse proxy in front of the runtime.

- **Traefik may reject before us.** Bodies >2MB sometimes get rejected by the reverse proxy with `502 Bad Gateway` before reaching the gateway. The configured `maxBytes` is the gateway's view; infrastructure between the caller and us may impose its own.

## Security model

- **Path-is-secret** for one-shot. 16 bytes of entropy → 22 base64url chars. Anyone with the URL can deliver one callback. Don't leak the URL to logs / tickets / chat.
- **A persistent trigger without `signingSecretRef` is protected by its name alone, and the name is readable.** `/webhooks/new-order` can be guessed, and anyone who reaches it starts a run with whatever body they send. When the provider signs its calls, declare `signingSecretRef` (and `signingHeader` / `signingAlgorithm`). When it cannot, give the trigger a name with a random part (for example `new-order-7f3k9q2m`), treat the URL as a secret, and tell the operator that the URL is the only credential.
- **Per-provider verification in the artifact**. The runtime doesn't validate provider signatures (Stripe's `Stripe-Signature` is HMAC over a specific concat; GitHub's `X-Hub-Signature-256` is HMAC over the raw body; each is different). The artifact reads `event.payload.headers` + `event.payload.bodyRaw` and runs the provider's library function. **Always verify in production paths.**
- **No GETs handled.** A browser pasting the URL gets a `200 {"ok":true,"hint":"webhook endpoint; POST only"}` and nothing more. No directory listing, no exposure of the registration table.
- **Smoke-safe.** Smoke runs (`FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`) skip the external POST that would normally hand the URL out, so no real callbacks land during build acceptance.
- **Revoked-then-replayed** safe. After `one_shot_fired`, the row's `revokedAt` is set; lookup returns null; handler replies 404. A retried delivery cannot wake a different wait.

## Diagnostics

Three places to look when a webhook didn't fire:

| Symptom | Where to look |
|---|---|
| Artifact never resumed | `sqlite3 "${PLAYER_ONE_STATE_DIR:-$HOME/.1p}/jobs/orchestration.db" "SELECT name, runId, expiresAt, revokedAt, revokedReason, fireCount, lastFiredAt FROM webhook_registrations WHERE runId='<runId>';"` — was the row created? Is it revoked already? |
| External service POSTed but row didn't see it | `logs_query` filtered to the delivery window, looking for `[runtime webhook]` and the `name`. The handler logs every call. `journalctl` is not available on container tenants. Also check Traefik / reverse-proxy logs to confirm the request actually reached the runtime. |
| `register()` returned `{ok:false}` | Read `result.error` and `result.reason`. `feature_unavailable` means `PLAYER_ONE_PUBLIC_URL` isn't set; `invalid_input` means `expiryMs` was missing/invalid; `name_in_use` is essentially impossible (collision on 16 bytes of entropy) but indicates retry. |

## Operator-facing reference

For the operator: webhooks let flows say "call this URL when you're done" and have the flow resume on its own. They cost nothing to use. The only deployment requirement is that the runtime knows its own public URL — the operator sets `PLAYER_ONE_PUBLIC_URL` once per deployment (see the environment variable reference, `docs/technical/reference/environment.md`). After that, any flow that needs a callback works.

## Granting the signing secret

A signed trigger verifies with its Vault item only once the item grants `use` to the trigger's integration principal. `flow_triggers_list` shows it on each signed webhook trigger as `vaultPrincipalId` (`flow-webhook:<workspaceId>:<flowName>:<trigger>`, with a `:` or `%` in a name written `%3A` or `%25`); copy it rather than build it, because a grant to any other spelling reaches nobody. Ask for it after the build, with `oc_vault` `access_request`, `ref` the item the trigger's `signingSecretRef` names, `access: "use"`, `principalType: "integration"` and that `principalId`. Only a flow in your own workspace, or this chat's project workspace, can be asked for, and only for its own signing item: the Vault refuses any other item (`flow_webhook_item_mismatch`), and checks again when the operator approves, so a flow edited since the request is refused then. The operator approves or denies it on the request's card, and the grant exists only after the approval, so until then an activated webhook answers `hmac_verification_unavailable_sha256`. The approval does not activate the trigger: a disabled one stays disabled. The grant is the webhook's: you never hold the item through it. Never try to grant it yourself (`share` is refused for a webhook) or through the Vault admin endpoint: the operator's approval is the grant.
