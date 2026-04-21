---
name: agency-gateway
description: "OpenClaw gateway protocol v3: WebSocket connection, authentication, RPC methods, events, session keys."
metadata:
  openclaw:
    emoji: "🔌"
disable-model-invocation: true
---

# OpenClaw Gateway

The UI and voice bot communicate with the OpenClaw gateway over WebSocket using protocol v3. The gateway handles agent sessions, LLM routing, tool execution, and plugin-registered RPC methods.

## Connection flow

1. Open WebSocket to gateway URL (e.g. `wss://host/ws`)
2. Receive challenge from server
3. Send `connect` request with client identity, role (`operator`), scopes, auth token, optional device token
4. Receive `hello-ok` with server info, snapshot (presence, health, agents), gateway policy
5. Connection established -- can send requests, receive events

**Client identity**: `client.id: "gateway-client"`, `client.mode: "backend"` (avoids `controlUi.allowedOrigins` check).

## Authentication

- **Auth token**: 48-hex-char token (192 bits entropy) stored in `openclaw.json`
- **No token** -> `NOT_PAIRED` error
- **Wrong token** -> token mismatch
- **Skip handshake** -> first request must be `connect`
- All auth failures close socket with code 1008
- Rate limiting per client IP

### Device pairing

Fresh Ed25519 keypairs trigger a pairing approval flow. For automated/test scenarios, approve via SSH: `clawdbot approveDevicePairing <deviceId>`.

## Request/response pattern

- Requests carry a UUID correlation ID
- 30-second timeout per request
- Frame types: `req`, `res`, `event`

### Dual-response pattern

Some RPCs (agent calls) send two frames:
1. **Immediate ack** -- confirms the request was received
2. **Delayed error** (if applicable) -- sent as a `res:error` synthetic event

The UI listens for `res:error` events keyed by correlation ID to catch late failures (e.g. provider errors that surface after the initial ack).

## Events

- **`health`** -- broadcast when agent state changes. Contains agent list with session counts.
- **`agent`** events -- double-wrapped: `{ type: "event", event: "agent", payload: { sessionKey, event, ... } }`

Agent event streams inside payload:
- `{ stream: "lifecycle", data: { phase: "start"|"end" } }`
- `{ stream: "tool", data: { phase: "start"|"result", name: "tool_name" } }` (requires `"tool-events"` in `caps` during connect)
- `{ stream: "assistant", data: { text, delta } }`

## Session key canonicalisation

Gateway prepends `agent:<agentId>:` to all session keys. When subscribing to agent events, use the canonical form (`agent:main:${sessionKey}`), not the raw key sent in RPC calls.

## Core RPC methods

### Agents

| Method | Params | Returns |
|--------|--------|---------|
| `agents.list` | `{}` | Full agent detail (name, theme, emoji, avatar, model, heartbeat) |
| `agents.update` | `{ agentId, model?, name?, workspace?, avatar? }` | Updated agent |

### Models

| Method | Params | Returns |
|--------|--------|---------|
| `models.list` | `{}` | `{ models: { id, name, provider, contextWindow?, reasoning? }[] }` |

### Skills

| Method | Params | Returns |
|--------|--------|---------|
| `skills.status` | `{}` | All skills with state, requirements, install specs |
| `skills.update` | `{ name, enabled?, apiKey?, envVars? }` | Updated skill |
| `skills.install` | `{ name }` | Install result (ok:true if command exits 0) |

### Sessions

| Method | Params | Returns |
|--------|--------|---------|
| `sessions.preview` | `{ keys: string[], limit?, maxChars? }` | Preview items with role and text |

### Config

| Method | Params | Returns |
|--------|--------|---------|
| `config.get` | `{}` | `{ config: { ... }, hash: "..." }` (no key-based filtering) |
| `config.patch` | `{ path, value }` | Updated config |

**Important**: `env.vars` in config are NOT injected into the actual process environment. `onboard.status` checks real env vars, so keys in `env.vars` only are invisible to provider detection.

### Orchestration

See the `agency-orchestration` child skill for full details. Key methods: `job.list`, `job.get`, `job.run`, `job.healthCheck`, `team.retryTask`, `team.operatorInbox`.

## Client features (GatewayClient)

- Automatic reconnection with exponential backoff (1s to 30s)
- Tick heartbeat monitoring
- Sequence gap detection
- Event subscriptions via `on(event, handler)`
- Settings persistence in localStorage (`oc:gateway` for config, `oc:device-token` for device token)

## Connection status states

`disconnected` -> `connecting` -> `challenge` -> `authenticating` -> `connected`

Error states: `error`, `pairing-required`, `reconnecting`

## Key files

- `ui/src/gateway/client.ts` -- GatewayClient WebSocket implementation
- `ui/src/gateway/types.ts` -- ConnectionStatus, HelloPayload, GatewaySnapshot, AgentInfo
- `ui/src/gateway/store.ts` -- reactive state store
- `ui/src/gateway/hooks.ts` -- React hooks for gateway state
- `engram/concepts/apis/openclaw-gateway-protocol.md` -- full protocol reference
