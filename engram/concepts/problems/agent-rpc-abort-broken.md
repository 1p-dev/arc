---
created: 2026-03-10
updated: 2026-03-16
---

# Agent RPC Abort Broken (openclaw/openclaw#42172)

Player One bug: the `agent` RPC handler never creates or registers an `AbortController`, so `chat.abort` cannot stop UI-initiated agent runs. Channel messages (`chat.send`) work fine because they register in `chatAbortControllers`.

## Two message paths in the gateway

| Path | Handler | AbortController | Abort works? |
|------|---------|----------------|--------------|
| `chat.send` | `src/gateway/server-methods/chat.ts` | Created and registered in `chatAbortControllers` | Yes |
| `agent` RPC | `src/gateway/server-methods/agent.ts` (`dispatchAgentRunFromGateway`) | Not created | No |

The downstream pipeline (`agentCommandFromIngress` -> `agentCommandInternal` -> `runEmbeddedPiAgent`) fully supports `abortSignal` -- only the gateway-level creation is missing.

## Consequence

When the user clicks Stop and sends a new message, the old run keeps the session lane lock (`enqueueCommandInLane`). The new message queues behind it, then runs against a confusing transcript (completed old response + new user message).

## Current fix

The source-built runtime owns agent-RPC abort-controller registration in
`runtime/src/gateway/server-methods/agent.ts`; do not patch compiled files.

The patch:
1. Creates an `AbortController` before the `agentCommandFromIngress` call
2. Registers it in `chatAbortControllers` (keyed by runId + sessionKey)
3. Passes `abortSignal` into the ingress options
4. Cleans up from `chatAbortControllers` in both `.then()` and `.catch()`

Handles two compiled layouts:
- **Layout A** (inlined, v2026.3.2): `dispatchAgentRunFromGateway` inlined by bundler
- **Layout B** (wrapper preserved, v2026.3.8): `dispatchAgentRunFromGateway` as named function

## Sub-agent cascade

`runtime/src/gateway/server-methods/chat.ts` owns cascading an abort to
sub-agents. This remains necessary because spawned workers use a different
runtime path than the coordinator's agent RPC.

The cascade patch injects `stopSubagentsForRequester({ cfg: loadConfig(), requesterSessionKey })` into both abort paths in `chat.abort`:
- Path 1 (no runId, by-sessionKey): always cascades after aborting
- Path 2 (with runId): cascades only when `res.aborted` is true

`stopSubagentsForRequester` (from `auto-reply/reply/abort.ts`) uses the subagent registry + `abortEmbeddedPiRun` to stop children recursively -- it does not rely on `chatAbortControllers`. Both functions are already imported in the compiled `gateway-cli-*.js`.

## Related patch

The runtime also filters `openclawAbort`-tagged messages from session history,
preventing the model from seeing aborted partial responses.

## Dist file mapping (v2026.3.13)

| Code | Compiled into |
|------|--------------|
| Agent RPC handler (gateway server methods) | `gateway-cli-*.js` |
| Agent command pipeline (`agentCommandInternal`, `prepareAgentCommandExecution`) | `agent-*.js` (was `reply-*.js` in v2026.3.8) |
| Embedded runner (`sanitizeSessionHistory`, `runEmbeddedPiAgent`) | `plugin-sdk/thread-bindings-*.js` (was `pi-embedded-*.js` in v2026.3.8) |

## Key types

- `chatAbortControllers`: `Map<string, ChatAbortControllerEntry>` on gateway context
- `ChatAbortControllerEntry`: `{ controller, sessionId, sessionKey, startedAtMs, expiresAtMs }`
- `chat.abort` with no runId: iterates all entries matching sessionKey
- `chat.abort` with runId: direct `.get(runId)` lookup

## History

- 2026-03-10: Diagnosed root cause, created gateway patch, verified against v2026.3.8
- 2026-03-10: Added cascade patch for sub-agent abort via stopSubagentsForRequester
- 2026-03-15: Cascade patch updated for v2026.3.13 (requester field + unauthorized check in Path 1; regex matching)
- 2026-03-16: Note: gateway imports from specific agent chunk files (e.g. `agent-DtkrV7dn.js` from `gateway-cli-CuZs0RlJ.js`) -- not all agent-*.js files are used by the gateway
