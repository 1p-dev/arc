# The compact presentation survives the chat's own navigations (2026-09-06)

Follow-up to [the compact route, presence env and framing](2026-09-06-rider-compact-route-and-presence-env.md), which landed the flag itself (`d79bc398c`). Found live in a Sidekick chat window (WebView2 on `https://instance.example.com/chat/<agentId>?presentation=compact&surface=sidekick-desktop&os=...`): the window opened compact and then lost it, twice over, without anybody navigating anywhere.

## The bug

The chat page rewrites its own URL as you use it, and each rewrite `replace`s the history entry with a bare path.

- `ui/src/pages/Index.tsx` canonicalises `/chat/main` to `/chat` one render after mount, so the DEFAULT agent's window dropped the query immediately and painted the full app shell inside a frameless native window.
- The first message moves the URL from `/chat/<agentId>` to the session path, dropping it again.

`PresentationProvider` re-derived the presentation from `useLocation()` on every render, so a dropped query ended the compact presentation in the running document: the shell came back, and `AgentRuntimeProvider`'s surface flipped from `sidekick-desktop` to `webchat`. The rail logged `Surface detached: sidekick-desktop` for a viewer that had not gone anywhere, and the agent's standing `[Active surfaces: ...]` line lost the window's environment with it.

## The fix, in two independent halves

**The document decides its presentation once.** `ui/src/contexts/PresentationContext.tsx` parses the location on first render and holds it in state for the life of the document. This is a third bounded exception to [routed UI state](../../../concepts/decisions/routed-ui-state.md): the presentation belongs to the window, not to the location. The gateway proves the point from the other side, because `isCompactPresentationRequest` sets `frame-ancestors` from the flag on the FIRST document request and can never revisit it. Holding it also means a client-side move off the chat routes keeps the compact shell, which is right for a window with no navigation chrome: whatever it opens is still that one window.

**The URL keeps the flag too**, so a reload or a copied link lands compact again and the gateway still sees it. `withPresentationSearch(target, search)` in `ui/src/lib/presentation.ts` carries only the presentation's own parameters (the flag, `surface`, the seven environment identifiers) onto the next URL, never the rest of the query: `forge`, `flowEdit` and `kickoff` each have their own rules about surviving a navigation, and a blanket `location.search` carry would have decided them by accident. A query the target built for itself wins. Index routes all five of its chat-route rewrites through it: the two canonicalising moves, the first message's move to the session path, the flow-edit key and the agent deep link.

Nothing changed in the gateway, and nothing changed in `useSurfacePresence`. With the presentation stable, the presence effect's inputs no longer change on a path move, and the session key does not change either, because `onChatStarted` hands Index the key presence already attached with. One attach, no detach.

## Tests

- `ui/src/lib/presentation.test.ts`: `withPresentationSearch` carries the flag, surface and environment, merges with a target's own query without overwriting it, carries nothing else, and leaves an ordinary navigation untouched.
- `ui/src/test/compact-presentation-navigation.test.tsx`: a Sidekick window that rewrites its URL the way Index does. The presentation and the address both survive the canonicalising move and the session-path move; the presentation survives even a navigation that drops the parameters; the surface attaches once as `sidekick-desktop` and never detaches; a plain `/chat` visit is untouched. It also reads `Index.tsx` and asserts every chat-route navigation is built through the helper, because the page needs half the app's providers to render and cannot be exercised directly.

Gotcha for anyone writing that kind of source-reading test: Vite rewrites a LITERAL `new URL("./x", import.meta.url)` into an asset URL, so `fileURLToPath` throws `The URL must be of scheme file`. Pass the relative path through a variable, as `new-chat-page-skeleton.test.tsx` does.

## Open

Still nothing run in a real WebView2. The stage 1 chat-window check on Windows now also covers the two moves above: open on the default agent, send a message, confirm the window stays compact and the rail shows one `sidekick-desktop` attach.
