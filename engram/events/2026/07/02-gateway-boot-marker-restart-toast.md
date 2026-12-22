# Gateway boot marker drives the restart toast (2026-07-02)

**Problem.** The UI's "Gateway reconnected" toast fired on every websocket
drop/resume — proxy blips, laptop sleep, post-compaction reconnect storms — so
it was mostly false alerts. The operator asked for it to be tied to REAL
gateway restarts.

**Fix (commit 3e09471c).** New `snapshot.bootedAtMs` in the hello-ok snapshot:
the UTC ms instant the gateway process started, captured once in
`runtime/src/gateway/server/health-state.ts` as
`Date.now() - process.uptime()*1000` (derived from process.uptime() so slow
module-graph boots don't shift it; constant per boot, unlike `uptimeMs` which
is recomputed per snapshot). Schema: optional field in `SnapshotSchema`
(`runtime/src/gateway/protocol/schema/snapshot.ts`) for cross-version compat.

UI (`ui/src/gateway/store.ts`): on reconnect it compares the marker against the
previous connection's value. Moved marker → "Gateway restarted" toast.
Unchanged → no toast (the connection indicator already covers the down state);
the stale-UI-build probe still runs on every reconnect so a stale bundle always
gets the reload countdown. Marker missing on either side (older gateway, e.g.
dev against an old instance) → falls back to the old toast-on-every-reconnect
with the unconfirmed "Gateway reconnected" copy.

**Reusable bits.**
- `bootedAtMs` is a general "same gateway process?" identity signal — any
  client (node client, CLI) can compare it across reconnects to distinguish
  restart from socket blip, or display "gateway up since".
- Verification recipe for hello-snapshot changes without a full deploy: boot an
  isolated source gateway (`OPENCLAW_STATE_DIR=<tmp> OPENCLAW_GATEWAY_TOKEN=<t>
  OPENCLAW_SKIP_CHANNELS=1 OPENAI_API_KEY=dummy pnpm gateway:dev`; config needs
  `gateway.mode: "local"`; the dev runner picked port 19001 despite
  `gateway.port` in config) and drive the v3 handshake with a small `ws` script
  modelled on `debug/ws-rpc.cjs`. Confirmed marker stable across two hellos of
  one process and moved after a restart.
