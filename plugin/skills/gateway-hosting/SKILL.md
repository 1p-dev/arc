---
name: gateway-hosting
description: "Manage the tenant's public sites, domains and port bindings through the gateway hosting API. Use when the operator wants to publish an app, attach or verify a custom domain, inspect bindings, or stop a hosted site."
tier: core
keywords: ["host", "deploy", "publish", "website", "domain", "online", "internet", "public", "url", "site", "binding"]
metadata:
  openclaw:
    emoji: "🌐"
disable-model-invocation: true
---

# Gateway hosting

The tenant gateway exposes the operator's self-service hosting API on its loopback compatibility listener. Easy Admin remains the source of truth for plans, DNS and public bindings.

Prefer `host_site` for managed applications. Its `host-app` action records the process, restarts it after gateway boots, respawns failures and requests the public binding directly. Use the HTTP API below for custom domains, binding inspection and low-level recovery.

## Connection

The runtime provides:

```bash
EASY_GATEWAY_INTERNAL_URL="${EASY_GATEWAY_INTERNAL_URL:-http://127.0.0.1:8081}"
EASY_INTERNAL_SECRET="<runtime secret>"
```

Every request needs:

```bash
-H "X-Internal-Secret: $EASY_INTERNAL_SECRET"
```

## Sites

Inspect the tenant's plan and current bindings:

```bash
curl "$EASY_GATEWAY_INTERNAL_URL/internal/sites/config" \
  -H "X-Internal-Secret: $EASY_INTERNAL_SECRET"

curl "$EASY_GATEWAY_INTERNAL_URL/internal/sites/bindings" \
  -H "X-Internal-Secret: $EASY_INTERNAL_SECRET"
```

Allocate a public site for a listening port, or stop it:

```bash
curl -X POST "$EASY_GATEWAY_INTERNAL_URL/internal/sites" \
  -H "X-Internal-Secret: $EASY_INTERNAL_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"port":3000}'

curl -X POST "$EASY_GATEWAY_INTERNAL_URL/internal/sites/3000/stop" \
  -H "X-Internal-Secret: $EASY_INTERNAL_SECRET"
```

## Domains

```bash
curl "$EASY_GATEWAY_INTERNAL_URL/internal/domains" \
  -H "X-Internal-Secret: $EASY_INTERNAL_SECRET"

curl -X POST "$EASY_GATEWAY_INTERNAL_URL/internal/domains" \
  -H "X-Internal-Secret: $EASY_INTERNAL_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"domain":"app.example.com"}'

curl -X POST "$EASY_GATEWAY_INTERNAL_URL/internal/domains/app.example.com/verify" \
  -H "X-Internal-Secret: $EASY_INTERNAL_SECRET"

curl -X DELETE "$EASY_GATEWAY_INTERNAL_URL/internal/domains/app.example.com" \
  -H "X-Internal-Secret: $EASY_INTERNAL_SECRET"
```

## Bindings

```bash
curl -X POST "$EASY_GATEWAY_INTERNAL_URL/internal/bindings" \
  -H "X-Internal-Secret: $EASY_INTERNAL_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"port":3000,"domain":"app.example.com"}'

curl -X PUT "$EASY_GATEWAY_INTERNAL_URL/internal/bindings/{bindingId}" \
  -H "X-Internal-Secret: $EASY_INTERNAL_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"isActive":false}'

curl -X DELETE "$EASY_GATEWAY_INTERNAL_URL/internal/bindings/{bindingId}" \
  -H "X-Internal-Secret: $EASY_INTERNAL_SECRET"
```

## Operator hand-off

Tell the operator whether the result is temporary or permanent. A `host_site host-app` registration and a promoted static mount survive gateway restarts. A plain development server or unpromoted mount does not.
