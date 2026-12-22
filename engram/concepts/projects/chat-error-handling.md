---
created: 2026-03-15
updated: 2026-03-15
---

# Chat UI Error Handling

Error messages in `ui/src/hooks/useChatSync.ts` are injected as proper `RawChatMessage` objects (role: "assistant") into `serverMessages` state, not temporary streaming overlays.

## Why

Previous approach used `streamTextRef` + `setTimeout(setStreamingMessage(null), 3000)` which made errors vanish after 3 seconds. Users could not read or reference them.

## Pattern

When adding new error paths in `useChatSync`:
1. Create a `RawChatMessage` with `role: "assistant"`
2. Append to `serverMessages`
3. Increment `lastMsgCountRef.current`
4. Call `resetStreamState()` and `setIsRunning(false)`
5. Never use the old streaming overlay pattern for errors

Error injection on run phase="error" now fires even if partial text was produced (removed `producedNoText` guard).
