---
name: gateway-hosting
description: "Publishing an app or static site with the hosting tool and managing it: host-app (a managed server at a stable public URL that restarts itself), a static mount, a temporary preview that expires, promote to permanent, list, logs, stop, restart, unmount. Custom domains are handed back to the operator. Applies when the operator wants an app or site published at a public URL, or a hosted one inspected, restarted or stopped. A site that is down is heal-hosting; hosting-router is the map."
tags: [tenant]
tier: core
keywords: ["host", "deploy", "publish", "website", "domain", "online", "internet", "public", "url", "site", "binding"]
metadata:
  player-one:
    emoji: "🌐"
    guides: [hosting]
disable-model-invocation: true
---

# Gateway hosting

Agents never receive the gateway's internal hosting credential and must not call its loopback compatibility API. Use `hosting`; the trusted tool makes any call to the install's binding service server-side.

- `host-app` with `public: true`: register a managed server, obtain a stable public URL, autostart after runtime boots and respawn failures.
- `mount`: publish a static workspace. Add `ttlMinutes` for a disposable preview; use `promote` after the operator confirms it should be permanent.
- `list`, `logs`, `stop`, `restart`, `unmount`: inspect and control existing registrations.

Custom domains and low-level binding changes are the operator's, made outside the instance wherever the install provides them. Give the operator the generated site URL and hand that step back rather than seeking an internal credential.

A person manages an app's addresses in the dashboard: renames one, adds their own domain, turns one off or removes it. The agent keeps what they did. `list` reads each site from the platform: the address it has now, its status, whether it is on, and the app's other addresses. One turned off stays off, and one removed is not made again, and `list` says so. When the platform does not answer, `list` shows what the last gateway start recorded and says so (`publicUrlAsOf`). `unmount` stops the site and removes every address on it, a person's own domain included (it stays theirs, free to use elsewhere): tell the operator which went, from `publicAddressesRemoved`.

## Operator hand-off

Tell the operator whether the result is temporary or permanent. A `hosting host-app` registration and a promoted static mount survive runtime restarts. A static mount with a TTL expires automatically; `unmount` removes either kind.
