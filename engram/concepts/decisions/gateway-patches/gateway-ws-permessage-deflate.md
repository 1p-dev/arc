# feat(gateway): enable permessage-deflate on the gateway WebSocket server

## What

`ws` defaults `perMessageDeflate` to `false`, so the gateway WS endpoint
(`/ws` on `instance.example.com` and `ai.example.com`) negotiated no compression: it
accepted the upgrade but never echoed `Sec-WebSocket-Extensions:
permessage-deflate`, so every JSON frame (chat deltas, history loads, tool
output, `sessions.list`, avatars-as-URL responses) went over the wire raw.

This patch enables it, configurably, defaulting to a memory-bounded profile.

## Where

- `src/gateway/ws-compression.ts` (new) -- env-driven option builder.
- `src/gateway/server-runtime-state.ts` -- passes `perMessageDeflate:
  resolveGatewayWsPerMessageDeflate()` into the one `new WebSocketServer({...})`
  the gateway constructs (the `noServer: true` instance shared across all bind
  hosts). `noServer: true` does not disable the extension -- `ws` still
  negotiates it from the constructor options during `handleUpgrade`.
- `src/gateway/ws-compression.test.ts` (new) -- mode + option resolution.

The canvas-host live-reload WS (`src/canvas-host/server.ts`) is intentionally
left uncompressed: it is dev-only and carries trivial reload pings.

## Why permessage-deflate and not brotli

`permessage-deflate` (RFC 7692) is the only compression extension the
WebSocket protocol defines and the only one `ws` implements (`node_modules/ws/
lib/` has `permessage-deflate.js` and nothing else; no browser negotiates
brotli/gzip on a WS upgrade). Brotli/gzip are HTTP `Content-Encoding` schemes
for file responses -- a different layer from WS frames. So "enable WS
compression" means deflate or nothing.

## Config (env, gateway restart to apply)

- `OPENCLAW_GATEWAY_WS_COMPRESSION`
  - unset / `deflate` / `on` / `1` / `true` / `yes` -> **bounded** (default)
  - `max` / `deflate-max` -> max-ratio
  - `off` / `0` / `false` / `no` / `none` -> disabled (upstream behaviour)
- `OPENCLAW_GATEWAY_WS_COMPRESSION_THRESHOLD` -> integer bytes; frames smaller
  than this are sent uncompressed. Overrides the per-mode default (bounded
  1024, max 256).

### Bounded (default)

`serverNoContextTakeover` + `clientNoContextTakeover` + `concurrencyLimit: 10`,
threshold 1024. No per-connection zlib context is retained between frames (the
dominant memory cost and the compression-DoS surface `ws` warns about), and the
number of live zlib streams is capped regardless of connection count. The
window/memLevel defaults are kept (not shrunk) so large frames -- history
loads, big tool output, `sessions.list` -- still compress well. The streaming
delta hot path (sub-1KB frames) is mostly sent raw because of the threshold and
the lack of a persistent dictionary.

### Max-ratio

Context takeover left on (the `ws` default sliding window) with a lower
threshold (256). The deflate dictionary persists across frames, so even small
streamed JSON deltas compress against the accumulated dictionary. Costs a
retained zlib context per connection (~tens to a few hundred KB each). Use only
if streaming-delta bandwidth dominates and connection counts are modest.

## Remove when

Upstream exposes a gateway config/env knob for WS compression, or flips the
`perMessageDeflate` default itself. Check the constructor:

```bash
git show <new-tag>:src/gateway/server-runtime-state.ts | grep -n "perMessageDeflate\|new WebSocketServer"
```

If upstream adds `perMessageDeflate` there (or a `gateway.ws.compression`
config key), drop `ws-compression.ts` + the constructor arg and migrate the env
names to the upstream knob.

## On upstream rebase

The `new WebSocketServer({ noServer: true, maxPayload: ... })` call is small and
stable. Re-add the `perMessageDeflate: resolveGatewayWsPerMessageDeflate()` arg
and the import. `ws-compression.ts` / `ws-compression.test.ts` are new files and
will not conflict.
