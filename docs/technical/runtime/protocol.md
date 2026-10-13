# Protocol and connection

This page explains the wire protocol behind [Your installation](https://docs.host.example.com/parts/your-installation/).

Every interactive surface of Player One speaks to the runtime over a single WebSocket carrying JSON text frames. The web UI, the command line, the voice service and the companion node apps all use the same protocol, and everything rides that one socket: chat, agent lists, job state, file trees, model pickers and live streaming.

The protocol version is `3`, defined as `PROTOCOL_VERSION` in `runtime/src/gateway/protocol/schema/protocol-schemas.ts`. It is negotiated on connect and there is no fallback to an earlier version.

## Transport

The runtime upgrades a WebSocket on its HTTP listener for any path that is not the canvas host path or the browser-login path, so the path itself carries no meaning to the protocol (`attachGatewayUpgradeHandler` in `runtime/src/gateway/server-http.ts`). The web UI defaults to `wss://<host>/ws` because deployments route that prefix to the runtime and strip it before it arrives (`resolveGatewayUrl` in `ui/src/gateway/settings.ts`).

Frames are compressed with `permessage-deflate`, enabled by default in a memory-bounded mode: no context takeover, a concurrency limit of ten zlib streams and a 1024-byte threshold below which frames go out uncompressed (`runtime/src/gateway/ws-compression.ts`). An environment variable switches it off or puts it in a higher-ratio mode.

Payload limits change across the handshake. Before a client is authenticated the socket accepts 64 KiB per frame; after `hello-ok` the limit is raised to 25 MiB and the per-connection send buffer is capped at 50 MiB (`runtime/src/gateway/server-constants.ts`). Both post-handshake numbers are advertised in the hello frame, so a client should read them rather than assume them.

## Frames

There are three frame types, discriminated by `type` and validated by TypeBox schemas in `runtime/src/gateway/protocol/schema/frames.ts`. Every schema is `additionalProperties: false`, so an unknown field is a rejection rather than something to be ignored.

| Frame | Direction | Fields |
|---|---|---|
| `req` | client to runtime | `id`, `method`, `params` (optional) |
| `res` | runtime to client | `id`, `ok`, `payload` (optional), `error` (optional) |
| `event` | runtime to client | `event`, `payload`, `seq` and `stateVersion` (all optional) |

The `id` on a request is chosen by the client and echoed on the response; the web UI uses `crypto.randomUUID()`. An error carries `code`, `message` and optionally `details`, `retryable` and `retryAfterMs`. The code is one of five values: `NOT_LINKED`, `NOT_PAIRED`, `AGENT_TIMEOUT`, `INVALID_REQUEST` and `UNAVAILABLE` (`runtime/src/gateway/protocol/schema/error-codes.ts`).

## One call, end to end

A request from the web UI for the homepage prompt rotator, as built by `GatewayClient.request` in `ui/src/gateway/client.ts`:

```json
{
  "type": "req",
  "id": "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
  "method": "agent.examplePrompts",
  "params": { "agentId": "main", "limit": 20 }
}
```

The reply, assembled by the handler in `runtime/src/gateway/server-methods/example-prompts.ts` and wrapped by the socket's `respond` function:

```json
{
  "type": "res",
  "id": "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
  "ok": true,
  "payload": {
    "agentId": "main",
    "source": "builtin",
    "prompts": [
      "Summarise what's happened across my agents in the last 24 hours.",
      "Draft a friendly reply to the last message I received."
    ]
  }
}
```

The full method list is on [Runtime RPC methods](../reference/rpc-methods.md).

## The connect handshake

1. The client opens the socket. The runtime assigns a connection id and immediately sends an `event` frame named `connect.challenge` whose payload is `{ nonce, ts }` (`runtime/src/gateway/server/ws-connection.ts`).
2. The client's first frame must be a request for the method `connect`. Any other frame, or connect parameters that fail schema validation, closes the socket with code 1008 and a reason naming the failure.
3. Protocol negotiation compares the client's `minProtocol` and `maxProtocol` against `3`. A range that does not include it is answered `INVALID_REQUEST` with the message `protocol mismatch` and closed with code 1002.
4. The connect parameters describe the client: `client.id` and `client.mode` come from closed sets (`webchat-ui`, `easy-control-ui`, `webchat`, `cli`, `gateway-client`, `openclaw-macos`, `openclaw-ios`, `openclaw-android`, `node-host`, `test`, `fingerprint`, `openclaw-probe`, plus the accepted legacy spelling `openclaw-control-ui`; and `webchat`, `cli`, `ui`, `backend`, `node`, `probe`, `test`), `role` is `operator` or `node`, `scopes` are drawn from `operator.admin`, `operator.read`, `operator.write`, `operator.approvals` and `operator.pairing`, and `caps` currently recognises one entry, `tool-events`, without which tool events are not delivered.
5. Credentials and device identity are checked, and pairing is decided. That is the subject of [Auth, devices and API keys](auth.md); the shape it takes on the wire is a `device` object carrying an Ed25519 public key and a signature over the challenge nonce, plus exactly one credential inside `auth`.
6. On success the runtime answers the connect request with an ordinary `res` frame whose payload is the hello document: `protocol`, the `server` block, `features.methods` and `features.events`, a `snapshot` of presence, health and agents, and a `policy` giving `maxPayload`, `maxBufferedBytes` and `tickIntervalMs`. A newly issued device token, when there is one, arrives under `auth`.

   The `server` block is `version`, `connId`, `commit` and `builtAt`. `version` is the runtime service version, which a deployment overrides with `EASY_VERSION`; `commit` and `builtAt` come from the runtime's build stamp and describe the build behind it. A client keeps one profile per gateway it connects to, and these three tell that profile which build it is on without a further call. They are additive: `commit` and `builtAt` are absent from a gateway that predates them, and the same pair is on `/health` for clients polling before they hold a socket.
7. The whole exchange has ten seconds by default before the runtime closes an unfinished handshake, overridable by environment variable.

`features.methods` is derived rather than hand-written: `listGatewayMethods()` in `runtime/src/gateway/server-methods-list.ts` unions a base list, every registered core handler and the methods of loaded channel plugins, then subtracts a deliberate unadvertised set. It is the authority for what a particular installation can do, since plugins change it.

## Connection states and reconnection

The browser client models the connection as eight states in `ui/src/gateway/types.ts`: `disconnected`, `connecting`, `challenge`, `authenticating`, `connected`, `pairing-required`, `reconnecting` and `error`. The three middle states map exactly to the handshake steps above, which is why a stall is diagnosable from the connection indicator alone.

Liveness is a heartbeat, not a ping. The runtime broadcasts a `tick` event every 31 seconds and advertises that interval as `policy.tickIntervalMs`; the client closes the socket if no tick arrives within twice the advertised interval. Because the client scales itself from the advertised number, changing the server interval does not break older clients.

Reconnection is exponential with a low ceiling: `min(1000 * 2 ** attempt, 7000)` milliseconds, so a blip recovers in a second and a longer outage is retried every seven seconds rather than drifting out to half a minute. The client only auto-reconnects after one successful handshake, so a first connect that fails surfaces as an error instead of a loop. Tab visibility, window focus and the browser's `online` event each force an immediate reconnect with the backoff reset, because a sleeping laptop leaves a half-open socket that never fires a close event.

Requests time out after 30 seconds. On a close, every pending request is rejected at once rather than left to that deadline, so a UI outbox can retry as soon as a new socket opens.

## How a call reaches a handler

After the handshake the socket accepts `req` frames and nothing else. Each one goes through `handleGatewayRequest` in `runtime/src/gateway/server-methods.ts`:

1. Authorisation. The role is parsed, checked against the method's role policy, and then against the caller's scopes unless the caller holds `operator.admin`. `health` is exempt. A refusal is `INVALID_REQUEST` naming the missing role or scope.
2. Rate limiting. The three control-plane writes (`config.apply`, `config.patch`, `update.run`) consume a budget; exceeding it returns `UNAVAILABLE` with `retryable: true` and a `retryAfterMs`.
3. Handler lookup. Plugin and WebSocket-layer handlers are consulted first, then the core handler map, except for a short unshadowable list that always resolves to core. An unmatched name returns `INVALID_REQUEST` with the message `unknown method: <name>`.
4. Execution. The handler runs inside a plugin runtime request scope so that work started inside it can dispatch back into the runtime.
5. Reply. The handler calls `respond(ok, payload, error)`, which is what writes the `res` frame.

## Events

Events are pushed on the same socket by the broadcaster in `runtime/src/gateway/server-broadcast.ts`. Some are unconditional, some need a subscription (the web UI calls `sessions.subscribe` on every connect) and some need a scope: a table of event scope guards withholds approval, pairing and session events from clients without the matching scope.

Two optional fields help a client reason about ordering. `seq` is a counter incremented per broadcast, and `stateVersion` carries `presence` and `health` revision numbers so a client can tell a stale snapshot from a current one. Broadcasts targeted at specific connections carry no `seq`.

One event is gated on having asked for it rather than on a subscription or a scope. `instance.overview.changed` reaches an operator as an ordinary broadcast (guarded at READ scope), and reaches a node only once that node has called `instance.overview` on its current connection via the per-watcher fan-out.

Two events say only WHAT changed and leave the reading to the client. `session.participants.changed { sessionKey }` goes to the connections subscribed to that chat's messages, which read `session.participants.get` again. `contacts.changed { ids }` goes to every operator connection with the write scope, coalesced for 200 ms and never more than 500 ids a frame, whenever the contacts store creates, edits, re-pictures, verifies, merges or deletes a contact (never for a speaker's `lastSeenAt`, which moves at most once a minute and is read with the next page read); a page reads again only the contacts it shows, through `contacts.list` with `ids`.

Backpressure is enforced per connection. A client whose send buffer passes the 50 MiB ceiling is skipped for events marked droppable (`tick` is one) and otherwise closed with code 1008 and the reason `slow consumer`.

## Where the request and response model leaks

The protocol reads like JSON-RPC and is not. There is no `jsonrpc` field, ids are opaque client strings, and, most consequentially, one request can be answered twice.

The `agent` method acknowledges immediately with `{ runId, status: "accepted", acceptedAt }` and then sends a second `res` frame carrying the same `id` when the run finishes, with `status` of `ok` or `error`. A client that treats the first reply as final is correct and ignores the second; a client that wants the result must keep the correlation alive past the first answer. The browser client resolves on the first and re-surfaces a late failure as a synthetic `res:error` event, which is why a chat message can fail visibly minutes after it was accepted. Because a retry would otherwise start a second run, `agent` requires an `idempotencyKey` and the runtime caches the outcome under that key for five minutes.

A refusal also arrives by two routes. The dispatcher populates the frame's `error` object, but a handler that declines deliberately commonly answers `respond(false, { error: <code>, message: <sentence> })`, which lands in `payload` and leaves the frame's `error` undefined, so a client reading only the frame's object loses the sentence. `resolveGatewayErrorShape` in `runtime/src/gateway/protocol/connect-error-details.ts` reads both, and the frame's object wins where both are present.

## Related

- [Runtime overview](README.md)
- [Auth, devices and API keys](auth.md)
- [Sessions and chat history](sessions.md)
- [Plugin SDK and extensions](plugins-and-extensions.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
- [Environment variables](../reference/environment.md)
- [Web UI architecture](../ui/README.md)
- [Your installation](https://docs.host.example.com/parts/your-installation/)
