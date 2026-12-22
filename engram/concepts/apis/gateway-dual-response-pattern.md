---
created: 2026-03-16
updated: 2026-03-16
---

# Gateway Dual-Response Pattern (Agent RPC)

The Player One gateway's `agent` RPC for async runs sends **two response frames** with the same request ID:

1. **First frame** (immediate): `ok: true` with `runId` -- acknowledgement that the run started
2. **Second frame** (delayed): `ok: false` with the actual error -- arrives after failover exhaustion (~20s) or run completion

The gateway client resolves the promise on the first frame. The second frame is not matched to a pending promise since it was already resolved.

## Problem

Callers that need to detect late failures (e.g. provider test UI) cannot rely on `agent.wait` alone -- it may take ~55s total (20s failover + 35s wait timeout).

## Solution

Gateway client emits a `res:error` synthetic event when a late error frame arrives for an already-resolved request. Callers race `agent.wait` against this event listener, failing as soon as the error frame arrives (~20s instead of ~55s).

## Related: disable failover for tests

`runtime/src/auto-reply/reply/agent-runner-utils.ts` limits the outer
`runWithModelFallback` loop to one candidate when the session key matches
`agent:passthrough:test:*`.

**Gotcha:** `resolveModelFallbackOptions` is duplicated across ~10 dist chunks. Patch must scan `plugin-sdk/reply-*.js` AND `plugin-sdk/dispatch-*.js`.

## Related: cooldown reset

`onboard.auth.clearCooldown` gateway method clears `cooldownUntil`, `disabledUntil`, `errorCount`, and `failureCounts` for all profiles matching a provider prefix. UI calls this before each provider test.
