# Health endpoints

Every health and readiness surface the runtime and the services expose, with its exact shape. The procedure for reading them when something is wrong is [Health and troubleshooting](../operate/health.md); this page is the lookup table.

Four components answer a health question of their own: the runtime over HTTP and over its protocol, the search indexer over HTTP, the voice bot over HTTP, and the vault broker over a Unix socket. Nothing else in the deployment ships one.

## Runtime

The runtime multiplexes WebSocket and HTTP on a single port, 18789 by default (`gateway.port` in `1p.json`, on a fresh install). All four HTTP probes are served there.

`/health` is claimed by the Player One authentication handler in `runtime/src/gateway/player-one-auth-http.ts` before the runtime loads its configuration, so it still answers when configuration loading is the thing that failed. The other three are served by the `gateway-probes` stage at the end of the request chain in `runtime/src/gateway/server-http.ts`. That stage's route table also maps `/health` to the shallow live answer, but the fallback is unreachable in the shipped runtime, because the Player One handler is always installed ahead of it.

### HTTP probes

| Path | Methods | What it checks | Status codes |
|---|---|---|---|
| `/health` | `GET`; `OPTIONS` is answered as a CORS preflight with 204 | Warm-up: whether the model catalogue has compiled, the boot steps have closed (waited for up to 60 s) and the runtime has published a terminal warm-up state | 200 once warm-up reports `ready`; 503 while it is still running and 503 after it failed; 405 with `Allow: GET` for any other method, `HEAD` included |
| `/healthz` | `GET`, `HEAD` | The process and nothing else: it is alive and answering HTTP. It never inspects warm-up, components or dependencies | 200 whenever the process answers at all; 405 with `Allow: GET, HEAD` for another method |
| `/ready` | `GET`, `HEAD` | Channel readiness, evaluated over the channel manager's runtime snapshot | 200 when every managed channel account is healthy or ignorable; 503 when one or more are failing, and 503 when the check itself throws; 405 as above |
| `/readyz` | `GET`, `HEAD` | Identical to `/ready`: the same handler, the same body | As `/ready` |

`/health` says nothing about channels and `/ready` says nothing about warm-up. They are separate questions with separate answers.

`/healthz`, `/ready` and `/readyz` send `Content-Type: application/json; charset=utf-8` and `Cache-Control: no-store`. `/health` sends the same content type, plus `Access-Control-Allow-Origin: *` when the request carries an `Origin` header. A `HEAD` on `/ready` or `/readyz` carries the status code with no body.

### Response bodies

`/health` once warm-up succeeded, 200:

```json
{
  "ready": true,
  "status": "healthy",
  "gateway": "ready",
  "warmup": "ready",
  "elapsedMs": "integer or null",
  "timestamp": "ISO 8601 string",
  "version": "gateway version string",
  "commit": "gateway build commit"
}
```

`/health` after warm-up failed, 503. This is the only branch that carries `error`:

```json
{
  "ready": false,
  "status": "unhealthy",
  "gateway": "warm-up failed",
  "warmup": "failed",
  "error": "string or null",
  "elapsedMs": "integer or null",
  "timestamp": "ISO 8601 string",
  "version": "gateway version string",
  "commit": "gateway build commit"
}
```

`/health` while warm-up is still running, or when no state file could be read, 503:

```json
{
  "ready": false,
  "status": "starting",
  "gateway": "warming up",
  "warmup": "warm-up status, or starting when none was read",
  "elapsedMs": "integer or null",
  "timestamp": "ISO 8601 string",
  "version": "gateway version string",
  "commit": "gateway build commit"
}
```

The warm-up statuses are `idle`, `starting`, `ready` and `failed`; a state file whose `status` field is missing reads as `idle`. The `gateway` field keeps its wire name.

`ready` means the boot is done, not only that the catalogue loaded (#878, v0.3.259). Once the model catalogue has loaded, the warm-up in `runtime/src/platform/gateway-warmup.ts` waits for every boot step still open to close before it writes `ready`, for at most 60 seconds (`BOOT_STEPS_WAIT_CAP_MS` in `runtime/src/infra/boot-profiler.ts`). It logs `[warm-up] readiness held <ms>ms until the boot steps closed (open at catalogue load: <steps>)`, or at the cap `[warm-up] boot steps still open after 60s (<steps>); writing the readiness marker anyway`. `elapsedMs` is the catalogue load alone, without that wait. Before this, the marker went out at catalogue load while the boot steps ran on, and WebSocket connects routed in that window timed out.

All three branches carry `version` and `commit`, so a client learns which build it is polling before the gateway is ready to hold a socket. They are the same pair the handshake reports as `server.version` and `server.commit`: the runtime service version, which a deployment overrides with `PLAYER_ONE_VERSION`, and the commit from the runtime's build stamp. On an unstamped source checkout the commit reads `dev`.

`/healthz`, always:

```json
{ "ok": true, "status": "live" }
```

`/ready` and `/readyz` with detail:

```json
{
  "ready": "boolean",
  "failing": "array of channel ids",
  "uptimeMs": "integer"
}
```

`/ready` and `/readyz` without detail:

```json
{ "ready": "boolean" }
```

`/ready` and `/readyz` when the readiness check throws, 503. Without detail this collapses to `{"ready": false}`:

```json
{ "ready": false, "failing": ["internal"], "uptimeMs": 0 }
```

Detail is granted to a request that arrives directly from a loopback address. Otherwise, if the runtime's auth mode is `none` there is no detail at all; if auth is configured, the request's bearer token is authorised against the same path an HTTP connect uses, and detail follows that result.

### Protocol methods

Three more health answers are reachable over the WebSocket protocol rather than HTTP.

| Method | What it does | Response keys |
|---|---|---|
| `health.ready` | Starts warm-up if its status is still `idle`, then reports the current state. Classified WRITE in `runtime/src/gateway/method-scopes.ts` | `ready`, `status`, `error`, `elapsedMs`, `startedAt`, `finishedAt`, `uptime` (seconds), `memoryMB` |
| `health` | The full channel, agent and session snapshot. Served at once from a cache younger than five minutes, one period of the channel health check on Background Tasks (`HEALTH_REFRESH_INTERVAL_MS`), which refreshes it with probes; every client connect starts a probed refresh too. `probe: true` forces a live channel probe, and an older cache makes the call wait for a fresh snapshot. A failed refresh answers with the `UNAVAILABLE` error code | `ok`, `ts`, `durationMs`, `channels`, `channelOrder`, `channelLabels`, `heartbeatSeconds`, `defaultAgentId`, `agents`, `sessions` (`path`, `count`, `recent`), `degraded` (`active`, `entries`) |
| `status` | The status summary. Sensitive fields are included only when the caller's connect scopes hold `operator.admin` | See the status summary in `runtime/src/commands/status.ts` |

The assistant reaches the same methods that the pages and the CLI use, so a question asked in chat and a probe run from a shell read one source.

### Warm-up state files

The warm-up mirrors its state to two paths, written only by the process that owns the runtime lifecycle.

| Path | Written | Contents |
|---|---|---|
| `/tmp/gateway-ready.json` | On every warm-up transition | `status`, `startedAt`, `finishedAt`, `elapsedMs`, `error`, `jitiCache` |
| `/tmp/gateway-ready` | When the status reaches `ready`, and removed on any other status | The finish timestamp as a single line |

Both are diagnostics, not the probe contract. `/health` reads the JSON with a 750 ms timeout and caches it once the status is terminal (`ready` or `failed`), so steady-state probing does not touch the disk after that.

### Compatibility listeners

Two optional extra listeners run in the same process, off unless `PLAYER_ONE_COMPAT_PUBLIC_PORT` or `PLAYER_ONE_COMPAT_INTERNAL_PORT` is set. `PLAYER_ONE_COMPAT_PUBLIC_HOST` defaults to `0.0.0.0` and `PLAYER_ONE_COMPAT_INTERNAL_HOST` to `127.0.0.1`. They serve only the Player One authentication and health routes plus plugin `/internal/` routes, never the WebSocket endpoint or the Control UI, and the internal port must differ from the runtime port.

| Path | Listener | Method | Auth | Body |
|---|---|---|---|---|
| `/health` | Both, and the main port | `GET` | None | As above |
| `/internal/health` | Internal only | `GET` | The `X-Internal-Secret` header, renameable with `PLAYER_ONE_INTERNAL_SECRET_HEADER`, compared in constant time against `PLAYER_ONE_INTERNAL_SECRET` | 200 `{"status": "healthy", "timestamp": "ISO 8601 string"}`; 401 with an empty body when the header is missing or wrong, and whenever no secret is configured |
| `/api/auth/gateway-status` | Both, and the main port | `GET` | None | 200 `{"gatewayReachable": "boolean"}` |

The runtime builds the authentication handler without supplying a reachability probe, so `gatewayReachable` falls back to its default and always answers `true`. Treat that route as one that exists rather than as a signal.

## Search indexer

The indexer listens on `SEARCH_INDEXER_PORT`, 4318 by default and set to 4318 in `deploy/docker-compose.yml`. It has no `/health` route and no container health check.

| Path | Method | What it checks | Status codes |
|---|---|---|---|
| `/admin/status` | `GET` | Index contents and the sync-run history, read from the indexer's own database. Not a liveness probe, though an answer does prove the process and its database are up | 200. The body has no failure branch |
| Anything unmatched | Any | Nothing | 404 with `{"ok": false, "error": "not_found"}` |

`/admin/status` is unauthenticated even when `SEARCH_INDEXER_API_KEY` is set: the bearer check guards the ingest, reindex and search verbs, not this one. Its answer is cached for 5 seconds and invalidated whenever a run changes state.

```json
{
  "ok": true,
  "version": "string",
  "indexName": "fts5",
  "documents": {
    "total": "integer",
    "lastIndexedAt": "ISO 8601 string or absent",
    "byType": "object mapping document type to integer"
  },
  "runs": {
    "total": "integer",
    "successful": "integer",
    "failed": "integer",
    "lastFinishedAt": "ISO 8601 string or absent",
    "latest": "one run row, or null",
    "recent": "array of up to 50 run rows"
  }
}
```

A run row:

```json
{
  "id": "string",
  "runType": "string",
  "source": "string",
  "status": "string",
  "startedAt": "ISO 8601 string or absent",
  "finishedAt": "ISO 8601 string or absent",
  "progressAt": "ISO 8601 string or absent",
  "processedCount": "integer",
  "upsertedCount": "integer",
  "deletedCount": "integer",
  "errorCount": "integer",
  "errorText": "string or absent"
}
```

`progressAt` is when the counters last moved, which is the only way to tell a long run from a wedged one.

The indexer is also a client of the runtime's `/health`. With `SEARCH_INDEXER_GATEWAY_HEALTH_URL` set, it polls that URL every 10 seconds before its first reconcile, counts any 2xx as healthy with a 5 second request timeout, and after 20 minutes gives up waiting and proceeds anyway. Its own HTTP server is already serving while it waits. With the variable unset it waits a fixed 4 minutes instead. Compose points it at `http://gateway:18789/health` and gates the container on `depends_on` with `condition: service_healthy`.

## Voice bot

The voice bot listens on `VOICE_BOT_PORT`, 7860 by default. `/health` and `/` are unauthenticated; `/tunnel/status` returns only `{"ok": true}` unless `VOICE_STATUS_TOKEN` is configured and presented as a Bearer token. None of them names a runtime.

| Path | Method | What it checks | Status codes |
|---|---|---|---|
| `/health` | `GET` | That the process is up, and reports its version and a redacted configuration summary. It does not check the tunnel, the providers or the chat target | 200 |
| `/` | `GET` | Nothing | 200, `{"ok": true, "message": "voice-bot is running"}` |
| `/tunnel/status` | `GET` | Plain liveness (`{"ok": true}`) when `VOICE_STATUS_TOKEN` is unset; with `VOICE_STATUS_TOKEN` set, requires `Authorization: Bearer <token>` and returns connected runtime count and tunnel telemetry without gateway ids | 200, 401 |

`/health`:

```json
{
  "ok": true,
  "version": "string",
  "summary": {
    "runtime": {
      "host": "string",
      "port": "integer",
      "log_level": "string",
      "boot_mode": "string"
    },
    "chat": {
      "target": "string",
      "api_base_url": "string",
      "has_api_key": "boolean",
      "default_model": "string or null"
    },
    "defaults": "the voice defaults block",
    "providers": {
      "stt_base_url": "string",
      "tts_base_url": "string"
    }
  }
}
```

Secrets are reported as `has_*` booleans and never echoed.

`/tunnel/status` returns `{"ok": true}` with no tenant count or tunnel telemetry when `VOICE_STATUS_TOKEN` is unset. When `VOICE_STATUS_TOKEN` is set, callers must present `Authorization: Bearer <token>` (otherwise the route returns `401`) to receive one entry per connected runtime. Every tunnel listed has proved its gateway id, since the voice bot refuses one that does not. A gateway id names a tenant and addresses its calls, so the list leaves it out; the voice bot's log names a runtime when its tunnel opens (`tunnel authenticated: gateway=<id>`).

```json
{
  "ok": true,
  "count": "integer",
  "tunnels": [
    {
      "connected": true,
      "connectedAt": "monotonic clock seconds",
      "lastPong": "monotonic clock seconds",
      "pendingRequests": "integer",
      "activeStreams": "integer"
    }
  ]
}
```

An empty `tunnels` list means no runtime is connected. A runtime that has dropped is removed from the registry rather than reported as disconnected.

## Vault broker

The broker has no HTTP surface. It answers a health frame on its Unix control socket, and the `player-one-vault health` subcommand is the client.

| Probe | Invocation | What it checks | Result |
|---|---|---|---|
| Control-socket health frame | `player-one-vault health [--control-socket <path>] [--timeout <duration>]`, with the socket defaulting to `/run/player-one-vault/control.sock` and the timeout to `2s`. The binary sits at `/usr/local/bin/player-one-vault` in the shipped image | Connects, writes a health request frame (kind `0x30`) and validates the response frame (kind `0x31`) | Exit 0 with the response as JSON on stdout; exit 1 with the error on stderr otherwise |

```json
{
  "status": "ok",
  "protocolVersion": 1,
  "startedAt": "epoch milliseconds"
}
```

The client rejects the broker as unhealthy unless the response frame's kind and stream id match the request, `status` is exactly `ok`, `protocolVersion` equals the compiled protocol version, `startedAt` is positive, and `startedAt` is no more than a minute in the future. There is no degraded or partial answer: it is healthy or it is an error.

## Container and compose checks

| Defined in | Service | Command | Interval | Timeout | Start period | Retries |
|---|---|---|---|---|---|---|
| `Dockerfile` | The runtime image | `curl -f http://127.0.0.1:18789/health` | 30s | 10s | 120s | 3 |
| `deploy/docker-compose.yml` | `gateway` | `curl -f http://127.0.0.1:18789/health` | 15s | 10s | 60s | 5 |
| `deploy/docker-compose.yml` | `fold` | `curl -f http://127.0.0.1:3030/health` | 30s | 10s | 15s | 3 |
| `deploy/docker-compose.yml` | `voice-bot` | `curl -f http://127.0.0.1:7860/health` | 30s | 10s | 20s | 3 |
| `services/voice-bot/docker-compose.yml` | `voice-bot` | `curl -f http://127.0.0.1:7860/health` | 30s | 10s | 20s | 3 |
| `Dockerfile.ui` | The web UI image | `wget -q --spider http://127.0.0.1/` | 10s | 3s | 5s | 3 |

Fold's endpoint belongs to that image rather than to this repository. The UI check requests the site root, not a health path. The `search-indexer` and `qdrant` containers define no health check at all.

`docker inspect --format='{{.State.Health.Status}}' <container>` reads the result as `starting`, `healthy` or `unhealthy`. A dependent compose service waits on it with `condition: service_healthy`, which is how `search-indexer` waits for `gateway`.

## The readiness sequence

What `/ready` and `/readyz` evaluate, in the order the code takes it.

1. The request path maps to the `ready` probe. If it does not, the stage declines and the request falls through to the 404.
2. The method must be `GET` or `HEAD`. Anything else is answered 405 with `Allow: GET, HEAD` and a `text/plain` body, and the readiness check never runs.
3. Detail visibility is decided before the check: a request arriving directly from a loopback address gets detail; otherwise, if the auth mode is `none` it gets none; otherwise its bearer token is authorised and detail follows that result.
4. The readiness checker answers from its cache when the previous evaluation is under a second old. `uptimeMs` is recomputed on every call, cache hit included.
5. Otherwise the checker takes the channel manager's runtime snapshot and walks every account of every channel.
6. Each account is evaluated in this order: an account that is disabled or unconfigured is `unmanaged` and healthy; an account that is not running is unhealthy; a busy account whose run activity belongs to the current lifecycle is healthy while that activity is under 25 minutes old and `stuck` once it is older; an account started less than 120 seconds ago is inside `startup-connect-grace` and healthy; an account reporting `connected: false` is `disconnected` and unhealthy; a connected account whose transport has been silent for more than 30 minutes is `stale-socket` and unhealthy; anything else is healthy.
7. Four unhealthy outcomes are then ignored on purpose, because none of them should remove an otherwise working runtime from service: `unmanaged`, `stale-socket`, an account in a terminal health state (`logged-out`, `plugin-error` or `restart-exhausted`), and an account that is not running but has a restart pending.
8. Any remaining unhealthy account puts its channel id into `failing`, and the walk moves to the next channel. One entry per channel, not per account.
9. `ready` is true when `failing` is empty. The status code is 200 when ready and 503 when not.
10. If the checker throws, the answer is 503 with `failing` holding the single entry `internal` and `uptimeMs` zero.

Warm-up is not part of this sequence. A runtime can be ready for channel traffic while `/health` is still 503, and the reverse.

## Related

- [Health and troubleshooting](../operate/health.md), the how-to this page serves.
- [Environment variables](environment.md) and [Configuration](../runtime/configuration.md), for the variables and keys named here.
- [Runtime overview](../runtime/README.md) and [Protocol and connection](../runtime/protocol.md), for the process and the RPC surface.
- [Runtime RPC methods](rpc-methods.md), for the rest of the protocol.
- [Channels and communication](../subsystems/channels.md), for what the readiness walk is inspecting.
- [Vault](../subsystems/vault.md), for the broker and its socket.
- [Services](../services/README.md) and [Search deployment](../operate/search.md), for the services and the search stack.
- [Anatomy of a tenant installation](../architecture/tenant-instance.md), for what runs where.
