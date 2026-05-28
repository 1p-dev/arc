---
name: config-gateway
description: "Writing to `gateway.*` -- port, bind, auth, TLS, Control UI, HTTP endpoints, reload mode, nodes, push, tailscale, remote. This is the most dangerous section to edit: a wrong bind or auth change locks you out and the only recovery is shell on the host. Read before touching anything under `gateway`."
parent: config-safety
metadata:
  openclaw:
    emoji: "\U0001F6AA"
disable-model-invocation: true
---

# `gateway.*` -- networking, auth, control surfaces

The gateway is the front door. A wrong write here locks every channel (UI, WebSockets, RPC). **Confirm with the operator first.**

Schemas: top-level shape in [openclaw/src/config/zod-schema.ts](../../../openclaw/src/config/zod-schema.ts); types in [openclaw/src/config/types.gateway.ts](../../../openclaw/src/config/types.gateway.ts).

## Restart-impact ladder (worst at top)

1. `gateway.bind`, `gateway.customBindHost`, `gateway.port`, `gateway.tls.*` -- listener rebind. Active WebSockets drop. Wrong value = nothing can connect. **Always pair `bind: "custom"` with `customBindHost`.**
2. `gateway.auth.mode`, `gateway.auth.token`, `gateway.auth.password` -- changes the auth contract. **You can lock yourself out.** A wrong token value means no further requests authenticate.
3. `gateway.controlUi.allowedOrigins`, `gateway.controlUi.allowInsecureAuth`, `gateway.controlUi.dangerously*` -- changes browser-side trust. UI may refuse to load.
4. `gateway.remote.*`, `gateway.mode` -- changes whether this gateway is local or proxying to a remote.
5. `gateway.tools.allow`/`gateway.tools.deny`, `gateway.http.endpoints.*`, `gateway.push.*`, `gateway.tailscale.*`, `gateway.nodes.*` -- behavioural changes, less likely to brick.
6. `gateway.reload.*`, `gateway.channelHealthCheckMinutes`, `gateway.channelMaxRestartsPerHour` -- tuning. Safe.

## Bind, port, TLS -- one batch or you brick yourself

### `gateway.bind` enum

```
auto      -- pick a reasonable interface
lan       -- bind to LAN
loopback  -- bind to 127.0.0.1 only (safest)
custom    -- requires gateway.customBindHost
tailnet   -- Tailscale-managed
```

If you write `bind: "custom"`, `customBindHost` must be set in the same batch. Without it, the gateway has nothing to bind to.

```bash
openclaw config set --batch-json '[
  {"path":"gateway.bind","value":"custom"},
  {"path":"gateway.customBindHost","value":"10.0.1.5"}
]' --strict-json --dry-run
```

### `gateway.mode` enum

```
local    -- run channels and agent runtime on this host (default)
remote   -- proxy through gateway.remote.*
```

### `gateway.port`

Integer. Any change drops active WebSockets. Coordinate with reverse-proxy config.

### `gateway.tls`

Strict object. Keys: `enabled`, `autoGenerate`, `certPath`, `keyPath`, `caPath`. If you set `enabled: true`, you must provide a valid `certPath` + `keyPath` OR set `autoGenerate: true`. Wrong cert paths = gateway exits at startup.

## Auth -- the lock-yourself-out section

### `gateway.auth.mode` enum

```
none            -- no auth (loopback only)
token           -- Bearer token (required by default for non-loopback binds)
password        -- password auth (required for Tailscale Funnel)
trusted-proxy   -- upstream proxy injects identity headers
```

### Lock-out rules

- `mode: "token"` requires `gateway.auth.token` to be set AND known to the client. Set the token first, verify the client has it, then change the mode.
- `mode: "password"` requires `gateway.auth.password`.
- `mode: "trusted-proxy"` requires `gateway.trustedProxies` (CIDR/IP allowlist) and `gateway.auth.trustedProxy.*` header mappings. Without trustedProxies, no proxy can authenticate, locking out everyone.
- `gateway.auth.allowTailscale: true` lets trusted tailnet identity satisfy auth -- only enable if the tailnet posture is strong.
- `gateway.allowRealIpFallback: true` enables `x-real-ip` fallback when `x-forwarded-for` is missing. Keep off unless the proxy stack requires it (spoofing risk).

### Rate limiting

`gateway.auth.rateLimit` controls login/auth attempt throttling. Keep enabled in exposed environments.

## Control UI

`gateway.controlUi` is the harness's admin UI. **Not part of Easy** -- do not enable/disable it in response to an Easy UI symptom (rule from `troubleshooting`).

Keys (all `.strict()`): `enabled`, `basePath` (URL prefix like `/openclaw`), `root` (assets path), `allowedOrigins[]`, `allowInsecureAuth`, `dangerouslyAllowHostHeaderOriginFallback`, `dangerouslyDisableDeviceAuth`.

`allowedOrigins` is the WebSocket origin allowlist. For any non-loopback Control UI deployment, set it explicitly. `["*"]` is "allow any browser origin" -- avoid outside tightly controlled local testing.

## `gateway.http`

```
gateway.http.endpoints.chatCompletions.enabled  -- OpenAI-compatible /v1/chat/completions endpoint (default: false)
gateway.http.endpoints.chatCompletions.maxBodyBytes (default: 20MB)
gateway.http.endpoints.chatCompletions.maxImageParts (default: 8)
gateway.http.endpoints.chatCompletions.maxTotalImageBytes (default: 20MB)
gateway.http.endpoints.chatCompletions.images.allowUrl (default: false -- data URIs always supported)
gateway.http.endpoints.chatCompletions.images.urlAllowlist (hostnames + *.wildcards)
gateway.http.endpoints.chatCompletions.images.allowedMimes
gateway.http.endpoints.chatCompletions.images.maxBytes (default: 10MB)
gateway.http.endpoints.chatCompletions.images.maxRedirects (default: 3)
gateway.http.endpoints.chatCompletions.images.timeoutMs (default: 10000)
gateway.http.securityHeaders.strictTransportSecurity  -- prefer setting at reverse proxy instead
```

## `gateway.reload`

```
gateway.reload.mode -- "off" | "restart" | "hot" | "hybrid" (default)
gateway.reload.debounceMs
gateway.reload.deferralTimeoutMs (default: 300000 = 5 min; lower risks aborting active subagent LLM calls)
```

Keep `hybrid` -- it applies hot edits in-process and restarts only when a key change requires it. `"off"` ignores live edits; `"restart"` always restarts on edit.

## `gateway.tools`

Gateway-wide tool exposure overlay -- coarser than agent/tool profiles.

```
gateway.tools.allow[]  -- absolute allowlist (overrides profiles)
gateway.tools.deny[]   -- absolute denylist (overrides all)
```

Use deny for emergency lockout. Use allow only for tightly curated production environments.

## `gateway.tailscale`

```
gateway.tailscale.mode -- "off" | "serve" | "funnel"
gateway.tailscale.resetOnExit (default: true)
```

`serve` = tailnet-only access. `funnel` = public internet (requires password auth).

## `gateway.remote`

For split-host topology where this gateway proxies to another runtime host.

```
gateway.remote.transport -- "direct" | "ssh"
gateway.remote.url       -- ws:// or wss:// (direct)
gateway.remote.token     -- bearer token (SecretRef preferred)
gateway.remote.password
gateway.remote.tlsFingerprint -- sha256, pins remote cert (MITM defence)
gateway.remote.sshTarget -- user@host or user@host:port (ssh transport)
gateway.remote.sshIdentity -- path to SSH key
```

## `gateway.nodes`

Per-node browser/exec routing.

```
gateway.nodes.browser.mode -- "auto" | "manual" | "off"
gateway.nodes.browser.node -- pin to a specific node id/name
gateway.nodes.allowCommands[] -- extra node.invoke commands beyond defaults (security-sensitive)
gateway.nodes.denyCommands[]  -- exact command-name block (does not inspect shell text)
```

`openclaw security audit` flags `allowCommands` entries as risky overrides.

## `gateway.push`

iOS push delivery via external relay.

```
gateway.push.apns.relay.baseUrl  -- HTTPS URL of the APNs relay
gateway.push.apns.relay.timeoutMs -- default 10000
```

Direct APNs auth (non-relay) remains env-based; only the relay path is configured here.

## Channel health-check tuning

```
gateway.channelHealthCheckMinutes
gateway.channelStaleEventThresholdMinutes (default: 30)
gateway.channelMaxRestartsPerHour (default: 10)
```

Safe to tune. Lower the threshold for faster fault detection.

## Common writes -- the safe pattern

### Change bind from auto to custom

```bash
openclaw config set --batch-json '[
  {"path":"gateway.bind","value":"custom"},
  {"path":"gateway.customBindHost","value":"10.0.1.5"},
  {"path":"gateway.port","value":18789}
]' --strict-json --dry-run
```

### Set/rotate the gateway auth token

Use SecretRef -- never inline the token.

```bash
openclaw config set gateway.auth.token \
  --ref-provider default --ref-source env --ref-id GATEWAY_TOKEN \
  --dry-run
```

### Enable Control UI on a known origin

```bash
openclaw config set --batch-json '[
  {"path":"gateway.controlUi.enabled","value":true},
  {"path":"gateway.controlUi.allowedOrigins","value":["https://control.example.com"]}
]' --strict-json --dry-run
```

## After the write

Tell the operator:
- "I'm about to restart the gateway. Existing WebSocket connections will drop and reconnect within ~10s."
- "If reconnect doesn't happen within 60s, the new config likely broke auth -- you'll need shell on the host to revert."

If you can, verify via a separate path (a probe RPC, a status endpoint) before the operator's UI tries to reconnect.
