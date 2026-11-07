---
name: gateway-hosting
description: "Publish and manage tenant sites through the trusted hosting tool. Use when the operator wants to publish an app, inspect or stop a hosted site, or needs a custom-domain hand-off."
tier: core
keywords: ["host", "deploy", "publish", "website", "domain", "online", "internet", "public", "url", "site", "binding"]
metadata:
  player-one:
    emoji: "🌐"
    summary: "Publishing and managing tenant sites with the hosting tool (host-app, static mount, promote, list, logs, stop, unmount) and handing custom domains back to the operator. Applies when the operator wants an app published or a hosted site inspected or stopped. A site that is down is heal-hosting; hosting-router is the map."
disable-model-invocation: true
---

# Gateway hosting

Agents never receive the gateway's internal hosting credential and must not call its loopback compatibility API. Use `hosting`; the trusted tool makes any call to the install's binding service server-side.

- `host-app` with `public: true`: register a managed server, obtain a stable public URL, autostart after runtime boots and respawn failures.
- `mount`: publish a static workspace. Add `ttlMinutes` for a disposable preview; use `promote` after the operator confirms it should be permanent.
- `list`, `logs`, `stop`, `restart`, `unmount`: inspect and control existing registrations.

Custom domains and low-level binding changes are the operator's, made outside the instance wherever the install provides them. Give the operator the generated site URL and hand that step back rather than seeking an internal credential.

## Operator hand-off

Tell the operator whether the result is temporary or permanent. A `hosting host-app` registration and a promoted static mount survive runtime restarts. A static mount with a TTL expires automatically; `unmount` removes either kind.
