---
name: config-browser
description: "Writing to `browser.*`, `nodeHost.browserProxy.*`, and `media.*` -- browser launch/CDP attachment, profile routing, SSRF policy for browser-tool fetches, snapshot defaults, remote/headless options, and inbound media filename/retention settings."
parent: config-safety
metadata:
  openclaw:
    emoji: "\U0001F310"
disable-model-invocation: true
---

# `browser.*`, `nodeHost.browserProxy.*`, `media.*`

Type: [openclaw/src/config/types.browser.ts](../../../openclaw/src/config/types.browser.ts).

## `browser.*` -- launch and attach

```
browser.enabled                          -- master gate
browser.cdpUrl                           -- remote CDP websocket URL
browser.color                            -- default accent for UI cues
browser.executablePath                   -- explicit Chrome/Chromium path
browser.headless                         -- force headless on local launch
browser.noSandbox                        -- DANGEROUS; disables Chromium sandbox
browser.attachOnly                       -- attach to external CDP only, never launch
browser.cdpPortRangeStart                -- starting local CDP port
browser.defaultProfile                   -- default profile name
browser.evaluateEnabled                  -- allow runtime script eval
browser.remoteCdpTimeoutMs               -- connect timeout
browser.remoteCdpHandshakeTimeoutMs      -- post-connect handshake timeout
```

`browser.noSandbox: true` disables Chromium sandbox isolation -- only enable when sandboxing fails on the host AND you accept the reduced isolation. Otherwise keep off.

## `browser.profiles.<name>`

Per-profile connection settings.

```
browser.profiles.<name>.cdpPort          -- per-profile CDP port
browser.profiles.<name>.cdpUrl           -- per-profile CDP URL
browser.profiles.<name>.userDataDir      -- Chrome user data dir (for existing-session attach)
browser.profiles.<name>.driver           -- "openclaw" | "clawd" (legacy) | "existing-session"
browser.profiles.<name>.attachOnly       -- per-profile attach-only override
browser.profiles.<name>.color            -- per-profile accent
```

`driver: "existing-session"` is for host-local Chrome DevTools MCP attachment (Brave, Edge, non-default Chrome). Use when the built-in auto-connect path would pick the wrong browser data directory.

## `browser.snapshotDefaults`

```
browser.snapshotDefaults.mode            -- "efficient" (only mode currently)
```

Strict optional object.

## `browser.ssrfPolicy` -- SSRF guardrails

Critical security control for browser-driven fetches.

```
browser.ssrfPolicy.allowPrivateNetwork                  -- legacy alias (use the dangerously-named key)
browser.ssrfPolicy.dangerouslyAllowPrivateNetwork       -- enabled by default for trusted-network operators
browser.ssrfPolicy.allowedHostnames[]                   -- exact + wildcard exceptions
browser.ssrfPolicy.hostnameAllowlist[]                  -- alternate field name (same semantics)
```

`dangerouslyAllowPrivateNetwork: false` enforces strict public-only DNS resolution. Set false in any non-trusted-network deployment.

`allowedHostnames` accepts exact hostnames and `*.example.com`-style wildcards.

## `nodeHost.browserProxy.*`

Expose local browser control across node routing.

```
nodeHost.browserProxy.enabled            -- expose local browser to remote nodes
nodeHost.browserProxy.allowProfiles[]    -- least-privilege profile allowlist
```

Empty `allowProfiles` exposes the full profile surface (including create/delete). A non-empty list enforces least-privilege and blocks persistent profile creation through the proxy.

## `media.*`

Top-level media behavior for inbound files.

```
media.preserveFilenames                  -- keep original filenames
media.ttlHours                           -- retention window for inbound media
```

`preserveFilenames: true` is useful when downstream automations depend on stable names; off reduces accidental filename leakage.

`ttlHours: 168` = 7 days. Unset = legacy "keep forever".

## Common writes

### Attach to a Chromium profile owned by the operator

```bash
openclaw config set --batch-json '[
  {"path":"browser.enabled","value":true},
  {"path":"browser.defaultProfile","value":"main"},
  {"path":"browser.profiles.main.driver","value":"existing-session"},
  {"path":"browser.profiles.main.userDataDir","value":"/home/op/.config/google-chrome"}
]' --strict-json --dry-run
```

### Lock down SSRF policy for an exposed deployment

```bash
openclaw config set --batch-json '[
  {"path":"browser.ssrfPolicy.dangerouslyAllowPrivateNetwork","value":false},
  {"path":"browser.ssrfPolicy.allowedHostnames","value":["api.example.com","*.internal.example.com"]}
]' --strict-json --dry-run
```

### Expose browser via node proxy with a narrow allowlist

```bash
openclaw config set --batch-json '[
  {"path":"nodeHost.browserProxy.enabled","value":true},
  {"path":"nodeHost.browserProxy.allowProfiles","value":["scrape-bot"]}
]' --strict-json --dry-run
```

## Restart impact

`browser.enabled` toggle restarts the browser subsystem. Profile changes apply on next browser open. SSRF policy is hot.

## Failure modes

- **Both `cdpPort` and `cdpUrl` on a profile.** The schema permits both shapes; runtime picks one. Be explicit -- use one.
- **`noSandbox: true` left on after debugging.** Permanent security regression. Revert when no longer needed.
- **`allowedHostnames` too broad.** Wildcards like `*.com` defeat the SSRF policy. Use exact subdomains.
- **`media.ttlHours` set very low.** In-flight files vanish before downstream processing completes.
