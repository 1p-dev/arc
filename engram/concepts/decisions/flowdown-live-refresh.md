---
created: 2026-04-10
updated: 2026-04-10
---

# Flowdown live refresh via orchestration events

## Decision

The Flowdown visualiser re-renders by subscribing to `workspace.files.updated` events on the orchestration stream. No file watchers. Debounce is 250ms and the path filter is exact match.

## Rationale

The orchestration stream is already polled every ~2.5s via `useOrchestrationEvents`. It is the canonical signal for file changes because it is driven by gateway-side tool calls and the `after_tool_call` hook -- which is what the linter and the LLM's own edits go through. Anything that bypasses this is racy.

`useFlowdownFile` clones the `FilePreviewPane` pattern:

- Revision counter bumped on every matching event
- Debounced bump via `setTimeout` with cleanup
- `loadIdRef` stale-fetch guard (increment at start of load, compare at end)
- `hasLoadedOnce` flag to suppress spinner flicker on re-fetches

Two deliberate differences from `FilePreviewPane`:

1. **Debounce: 250ms, not 1000ms.** Flow edits should feel snappy. The prototype animation budget is ~900ms per step flash, so the refresh latency needs to be well below that to keep the feedback loop tight.
2. **Path filter: exact match on `event.payload.path`.** Unrelated writes in the same workspace must not trigger a bump. A substring or startsWith match would cause spurious re-renders when editing neighbouring files.

## Latency budget

- **Typical:** ~1-1.5s from LLM tool call to visualiser flash
- **Worst case:** ~3s, dominated by the 2.5s orchestration poll interval
- **Upper bound is the poll interval.** When the orchestration stream lands a push WebSocket, Flowdown inherits it for free with zero code changes.

## Rejected alternatives

- **`fs.watch` / chokidar:** too slow in practice (3s debounce typical), and fires AFTER the gateway tool-path event emit anyway. Adds a second code path for no gain.
- **Parallel polling:** duplicates the orchestration stream's work and creates two sources of truth.
- **New WebSocket subscription:** premature -- the orchestration stream will get push eventually and that is the right place to add it.

## Change animation hookup

`useFlowdownFile` also exposes the previous `ParsedFlow` so `useFlowChangeAnimation` can diff with `diffFlow.ts` and flash changed/added steps for 900ms. The diff uses whitespace-normalised body comparison to avoid spurious flashes from reformatting.

## Files

- [ui/src/components/flowdown/useFlowdownFile.ts](../../../ui/src/components/flowdown/useFlowdownFile.ts) -- fetch + subscribe + diff
- [ui/src/components/flowdown/useFlowChangeAnimation.ts](../../../ui/src/components/flowdown/useFlowChangeAnimation.ts) -- flash state machine, 900ms per step
- [flowdown/lib/diffFlow.ts](../../../flowdown/lib/diffFlow.ts) -- pure AST diff

## Related

- [Flowdown visualiser right-panel](flowdown-visualiser-right-panel.md)
- [File viewers and editors](../projects/file-viewers.md) -- shares the `FilePreviewPane` pattern
