# Sidekick panel crash `tapClientLookup: Key "__optimistic__..." not found`, and why a stale fallback needs a new context value (UI lane, 2026-11-18)

Frank's report, 17 Nov: in the web chat inside the Sidekick side panel the whole app view sometimes fell over with `Error: tapClientLookup: Key "__optimistic__ZGMoKUa" not found`, caught by `[ErrorBoundary:app]`, just after `[useGatewayReadiness] runCheck` and `onboard.status ok` (a reconnect).

## The key

`__optimistic__<random>` is assistant-ui's "Thinking" placeholder. `ExternalStoreThreadRuntimeCore.updateMessages` deletes it and makes it again, under a fresh random id, on every store update while a reply is pending (the last message is the operator's and `isRunning`). A reconnect that reloads history swaps it under the row. The only id-keyed message lookup in our UI is the `Derived` client in `ThreadMessageList.tsx` (`client.thread().message({ id })`), and `tapClientLookup.get` throws on an absent key.

## How the row asks for a gone key

The thread's store (a `tapResourceRoot`) publishes on a macrotask, and React follows in a microtask. Two things make the gap reachable:

- `tapSubscribable` returns the runtime's live state, so when the provider draws again (`AssistantProviderBase` re-renders whenever its parent passes new children, as `SiteAssistPanel` does on every scroll) the store's render reads the runtime's new messages, and its layout-effect commit moves the clients to them. While the store's own update is still queued that commit tells nobody (`tapResourceRoot` returns before `subscribers.forEach` when the scheduler is dirty). The thread now holds the new placeholder, the list has not heard, and every row still asks for the old id.
- A listener of the store that draws a row's descendant at once (a `flushSync`) does the same.

Anything that draws a row's descendant in that gap for its own reason (a layout effect's state, a measurement, a context change) reads the dropped id in render, where `useSyncExternalStore`'s `getSnapshot` is not guarded (only the checks React makes from a store change and in passive effects are). Nothing above the row catches it but the app's boundary.

## The fix

`ThreadMessageList.tsx`: the row's message client falls back to the last client the row found when the thread has dropped the id (the tap client proxy keeps answering with its last state; nothing clears it), and every row sits in its own `ErrorBoundary` (`label="message-row"`, `resetKey` the row id, fallback "This message could not be displayed.") so one message that cannot draw is that message's notice, not the app's crash screen. `ErrorBoundary` gained `resetKey`, which clears a caught error when it changes.

## The trap in the fallback

The first version of the fix failed three existing thread tests (`thread-row-identity` mid-reply and earlier-entries, `prepend-anchor.thread` under an older id). A read that falls back to the stale client returns the old state, so a `useSyncExternalStore` check sees no change and forces no re-render. Before the fix the throw itself was the signal: React treats a throwing `getSnapshot` as changed and re-renders the reader. A reader that React skips because it is memoised and handed no new props then keeps drawing the old message after the row is handed its new id in place (the placeholder, the streamed overlay and the durable row share one row). The row now gives its readers a new context value (`Object.create(aui, { rowMessageId })`) as its id changes, which makes every `useAui` reader under it read again. Any fallback that swallows a throw a subscriber used to rely on must replace the signal.

## Tests

`ui/src/test/thread-row-lookup.test.tsx` (the real `useExternalStoreRuntime` and `ThreadMessageList`): the provider drawing again while the store's update is queued, then a descendant drawing (it asserts the thread has moved and the rows have not before it draws); a store listener drawing a row ahead of the list, with real scheduling (`IS_REACT_ACT_ENVIRONMENT` false); a row that throws gets a notice in its own place; the row tries again when handed another id. `ui/src/test/error-boundary.test.tsx`: `resetKey`.

## Live check in the Sidekick panel

There is no deterministic way to force the gap in the page. Open a chat in the panel, send a message, and while the reply is pending drop and restore the connection (or reload history); the reply row should carry on, with no crash screen. If a message still cannot draw, its row shows "This message could not be displayed." and the console has `[ErrorBoundary:message-row]` with the cause.
