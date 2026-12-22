# embedded-loopback

- **Source**: `src/gateway/call.ts`
- **Was**: `gateway-embedded-loopback.mjs`
- **Status**: Active -- source-level patch in an earlier fork

## What

Forces the embedded agent's `callGateway` to use loopback instead of reading `OPENCLAW_GATEWAY_URL` from the environment.

## Why

When `OPENCLAW_GATEWAY_URL` is set to the public URL (e.g. `https://gateway.example.com`), the embedded agent's `buildGatewayConnectionDetails` uses it for internal WebSocket connections. The URL fails `isSecureWebSocketUrl` because `https://` is neither `wss://` nor `ws://`, triggering a security error that blocks all `sessions_spawn` calls from coordinator agents.

## What it patches

Two files in `openclaw/dist/`:

1. `pi-embedded-*.js` -- embedded agent runtime (2 occurrences)
2. `plugin-sdk/reply-*.js` -- plugin SDK callGateway (2 occurrences)

Replaces the `OPENCLAW_GATEWAY_URL` env var read with `void 0`, forcing fallback to `ws://127.0.0.1:<port>` (loopback).

## Idempotent

Yes. Checks for sentinel comment.

## Remove when

Upstream fixes the embedded agent to always use loopback for self-connections, or adds a separate `OPENCLAW_GATEWAY_INTERNAL_URL` env var.
