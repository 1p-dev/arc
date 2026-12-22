# abort-cascade-subagents

- **Source**: `src/gateway/server-methods/chat.ts`
- **Was**: `gateway-abort-cascade-subagents.mjs`
- **Status**: Active -- source-level patch in an earlier fork

## What

Makes `chat.abort` cascade to sub-agents spawned by the aborted session, so stopping a coordinator also stops its children.

## Why

The gateway's `chat.abort` RPC handler aborts the active run for a session but does NOT cascade to sub-agents spawned by that session. Sub-agents spawned via `sessions_spawn` use an internal code path (not the gateway `agent` RPC), so they never register in `chatAbortControllers`. The only built-in cascade path is `stopSubagentsForRequester` in `abort.ts`, which is called by `tryFastAbortFromMessage` (channel abort) and session cleanup -- but NOT by `chat.abort`.

This means: when the UI stop button calls `chat.abort`, the coordinator run is aborted but all its sub-agents keep running. The sub-agents hold session lane locks, consume tokens, and may produce stale results.

## What it patches

Target: dist files containing the `chat.abort` RPC handler (typically `gateway-cli-*.js`).

Injects `stopSubagentsForRequester({ cfg: loadConfig(), requesterSessionKey })` after each abort path in the `chat.abort` handler:

- **Path 1** (no runId): after `abortChatRunsForSessionKeyWithPartials`
- **Path 2** (with runId): after `abortChatRunById`

Both `stopSubagentsForRequester` and `loadConfig` are already imported in the dist file (used by `sessions.ts` cleanup logic).

## Sentinel

`/* patched: abort-cascade-subagents */`

## Remove when

Upstream openclaw calls `stopSubagentsForRequester` from the `chat.abort` handler in `src/gateway/server-methods/chat.ts`. Check: `grep 'stopSubagentsForRequester' runtime/src/gateway/server-methods/chat.ts`.
