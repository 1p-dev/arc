---
name: config-gateway
description: "Writing to `gateway.*` -- port, bind, auth, TLS, Control UI, HTTP endpoints, reload mode, nodes, push, tailscale, remote. This is the most dangerous section to edit: a wrong bind or auth change locks you out and the only recovery is shell on the host. Read before touching anything under `gateway`."
parent: config-safety
metadata:
  player-one:
    emoji: "\U0001F6AA"
disable-model-invocation: true
---

# `gateway.*` -- networking, auth, control surfaces

The runtime is the front door. A wrong write here locks every channel (UI, WebSockets, RPC). **Confirm with the operator first.**

## Restart-impact ladder (worst at top)

1. `gateway.bind`, `gateway.customBindHost`, `gateway.port`, `gateway.tls.*` -- listener rebind. Active WebSockets drop. Wrong value = nothing can connect. **Always pair `bind: "custom"` with `customBindHost`.**
2. `gateway.auth.mode`, `gateway.auth.token`, `gateway.auth.password` -- changes the auth contract. **You can lock yourself out.** A wrong token value means no further requests authenticate.
3. `gateway.controlUi.allowedOrigins`, `gateway.controlUi.allowInsecureAuth`, `gateway.controlUi.dangerously*` -- changes browser-side trust. UI may refuse to load.
4. `gateway.remote.*`, `gateway.mode` -- changes whether this runtime is local or proxying to a remote.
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

If you write `bind: "custom"`, `customBindHost` must be set in the same write. Without it, the runtime has nothing to bind to.

```
site_admin({
  action: "update_config",
  section: "runtime",
  updates: { bind: "custom", customBindHost: "10.0.1.5" }
})
```

### `gateway.mode` enum

```
local    -- run channels and agent runtime on this host (default)
remote   -- proxy through gateway.remote.*
```

### `gateway.port`

Integer. Any change drops active WebSockets. Coordinate with reverse-proxy config.

### `gateway.tls`

Strict object. Keys: `enabled`, `autoGenerate`, `certPath`, `keyPath`, `caPath`. If you set `enabled: true`, you must provide a valid `certPath` + `keyPath` OR set `autoGenerate: true`. Wrong cert paths = runtime exits at startup.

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

### Device sign-in through the platform

`gateway.auth.platformDeviceSignIn` (boolean) lets phones signed in to Player One connect with the platform's instance tokens. Unset, it follows sign-in with Player One (on when OIDC is configured). `false` turns it off: devices pair the old way, and on the restart it triggers, every device token a platform-signed-in phone held stops working, so such a phone has to pair again. `true` without OIDC configured stays off, with a warning in the gateway log.

## Control UI

`gateway.controlUi` is the block that decides whether this runtime serves a dashboard over HTTP, and on what terms. On a bare-metal host it is how the Arc dashboard reaches the browser (`root` points at the installed bundle); on a k8s tenant a separate nginx container serves it and `enabled` is false. Either way, **do not enable, disable or repoint it in response to a UI symptom** (rule from `heal-troubleshooting`) -- on a gateway-served host that is how you take the dashboard down.

Keys (all `.strict()`): `enabled`, `basePath` (URL prefix like `/player-one`), `root` (the dashboard bundle: a directory holding `index.html`, or that `index.html`; no default, and an unset or unreadable root means nothing is served at `/`), `allowedOrigins[]`, `allowInsecureAuth`, `dangerouslyAllowHostHeaderOriginFallback`, `dangerouslyDisableDeviceAuth`.

`allowedOrigins` is the WebSocket origin allowlist. For any non-loopback Control UI deployment, set it explicitly. `["*"]` is "allow any browser origin" -- avoid outside tightly controlled local testing.

`allowInsecureAuth` and `dangerouslyAllowHostHeaderOriginFallback` are the **platform default**: both are on when unset, by the operator's ruling of 2026-09-08, so a tenant no longer sets them and the gateway no longer warns about them at boot. Only an explicit `false` turns one off, and either `false` can lock an operator out -- `allowInsecureAuth: false` refuses any Control UI session without a secure context and a paired device, and `dangerouslyAllowHostHeaderOriginFallback: false` refuses every browser origin absent from `allowedOrigins`, which also stops a non-loopback gateway starting until those origins are set. `security audit` reports both as informational while they are at the default.

## `gateway.http`

```
gateway.http.endpoints.chatCompletions.enabled  -- OpenAI-compatible /v1/chat/completions endpoint (default: false)
                                                   also serves GET /v1/models; either this or the responses endpoint being on is enough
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

Runtime-wide tool exposure overlay -- coarser than agent/tool profiles.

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

For split-host topology where this runtime proxies to another host.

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
gateway.nodes.browser.mode -- "auto" | "manual" | "off"; "off" refuses every node browser
gateway.nodes.browser.node -- default node for the command line's browser commands only
gateway.nodes.allowCommands[] -- extra node.invoke commands beyond defaults (security-sensitive)
gateway.nodes.denyCommands[]  -- exact command-name block (does not inspect shell text)
```

An agent's `oc_browser` call names its node on every call, so `auto` and `manual` read the same to it and the default node never stands in for a name; they still steer `1p browser` commands typed on the instance. `1p security audit` flags `allowCommands` entries as risky overrides.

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

```
site_admin({
  action: "update_config",
  section: "runtime",
  updates: { bind: "custom", customBindHost: "10.0.1.5", port: 18789 }
})
```

### Set/rotate the runtime auth token

Use SecretRef -- never inline the token.

```
site_admin({
  action: "update_config",
  section: "runtime",
  updates: { auth: { token: { source: "env", provider: "default", id: "GATEWAY_TOKEN" } } }
})
```

### Enable Control UI on a known origin

```
site_admin({
  action: "update_config",
  section: "runtime",
  updates: {
    controlUi: {
      enabled: true,
      allowedOrigins: ["https://control.example.com"]
    }
  }
})
```

## After the write

Tell the operator:
- "I'm about to restart the runtime. Existing WebSocket connections will drop and reconnect within ~10s."
- "If reconnect doesn't happen within 60s, the new config likely broke auth -- you'll need shell on the host to revert."

If you can, verify via a separate path (a probe RPC, a status endpoint) before the operator's UI tries to reconnect.
