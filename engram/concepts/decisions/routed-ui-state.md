---
created: 2026-05-21
updated: 2026-08-21
---
# Routed UI State

Routed UI state should have one source of truth: the URL.

## Rules

- Prefer path segments for primary tab and deep-link state.
- Use query parameters for secondary selectors such as `?file=...`.
- Do not mirror route-derived state into local React state. Derive selected tabs and panels from router params every render.
- Put structural deep-link fields on mailbox or alert messages instead of asking the UI to parse prose.
- Use session identity, not task identity, when a task can spawn multiple sessions.
- Tab filters must cover every state that the label promises. Counts and empty states should derive from the same full list as the visible tab.
- When a control is always mounted and spans every page, the URL cannot be its only source of truth. Give it one persistent owner, seed it from routes that encode an initial intent, and never let a lazily loaded page be the first publisher.
- Gate any list whose scope resolves asynchronously behind an explicit unresolved state. Do not paint cached rows or fire requests against a plausible default while the scope is still settling.
- Check every in-flight response against the scope key that is current when it lands, and route any coalesced trailing refresh through the latest callback rather than the original request closure.

## Patterns

The Team tab should scope session viewers per run, not per job, so historic runs keep their own transcript set.

FlowdownPane uses toolbar tabs with the panel below them. File deep-links on `/workspaces/<id>?file=<path>` should open the relevant workspace file directly.

Bookmark-style collapse tabs should sit outside overflow-clipped sidebars; otherwise the control can be geometrically correct but invisible.

## Global project scope (current since 2026-08-19)

The global header project dropdown is the live authority for project-aware browsing. `ProjectContext` owns a tri-state `ProjectScope`: one concrete project, **All projects**, or unresolved while Projects capability and the current project list settle. This is a second bounded exception to URL-derived state because project scope spans almost every route. The explicit All-projects sentinel persists under `aa:projectScope`; `aa:selectedProjectId` remains the last valid concrete restore target, so missing storage still resolves to Default Project and leaving global scope restores the previous project.

Legacy `scope=all` links, Search's legacy `projects=all`, and `/manage/active-agents/by-project/<projectId>` are one-shot route intents. The provider consumes a new intent during render before children commit; the URL does not continuously override a later dropdown choice. Selecting a concrete project removes only the seed parameter and preserves unrelated filters. An exact Active-agents project route overrides the prior header scope.

Readiness is a hard boundary, and **unresolved is a boot state, not a connection state**. While the scope has never resolved, `scopeProjectId` is unavailable, project data exposed by the context is empty, scoped hooks do not mount or request, and keyed readers hide retained payloads. Every asynchronous reader keys both displayed data and late-response acceptance to the current scope. Projects-disabled gateways bypass project resolution and keep their legacy global view without All-projects chrome.

Once a scope is known it stays known: a dropped socket does not un-decide a selection the operator already made. This is load-bearing rather than an optimisation. The gateway clears `features` on every disconnect, so re-resolving from scratch put the app back into unresolved for the whole reconnect window, and around eighteen surfaces gate hard on `ready` -- the chat-surface route guard, seven page bodies, the sidebar's pinned and folder chrome, every project action guard. Each blip therefore unmounted the chat surface, discarded page filters and in-progress forms, blanked the sidebar and disabled every create and save button with no tooltip; withholding the project list on reconnect additionally emptied `projects`, which took the header selector off screen. A stale id is still corrected the moment a fresh `project.list` lands, which is what the readiness gate is actually for (`b456c290f`, verified live on dev-host by closing the real socket).

In **All projects**, list reads with an optional project scope omit `projectId`. The sidebar is the deliberate RPC exception: `sidebar.chats.list` retains its required restore-target `projectId` and adds explicit `allProjects: true`, keeps agent and unread filtering independent, and carries a second independent `allProjectFolders` flag. Global pins and folders are shown, not omitted: the mode keeps the flat Pinned -> Folders -> Recent layout, concatenating every active project's folder tree under composite `{projectId, folderId}` identities (`5404553e9`). Writes that need an implicit current-project target use `requireProjectId()` and stop when it returns null; mutations whose target already identifies its scope, such as stopping an active run or restoring a Trash row, remain valid. New-chat and Project navigation are hidden. A blank or start-chat route restores the last valid concrete project (or Default Project) before rendering; an existing session-shaped route remains reachable and preserves global scope. Switching into All from a non-chat entity detail returns to the Dashboard.

## Sidebar agent scope (current since 2026-07-21)

The sidebar agent selector is the live authority for which agent's chats the app shows. It is deliberately not URL-derived: most routes do not encode an agent at all, and a URL-only override was proposed and rejected on 2026-07-21 for exactly that reason. This is the standing exception to the "derive from the router every render" rule, and it is bounded by the seeding and readiness rules below.

`ui/src/contexts/SessionContext.tsx` owns the selection as `selectedAgentId` / `setSelectedAgentId`. It is persisted independently for each concrete project and for the All-projects scope under the `aa:sidebarAgentSelections` localStorage key, via `readSidebarAgentSelection` / `writeSidebarAgentSelection` in `ui/src/lib/sidebar-agent-scope.ts`. The provider re-seeds during render when the project-scope key changes, not in an effect, so a scope switch never paints one frame of the previous scope's agent. During initialisation an explicit route agent wins, otherwise the saved selection wins, with `main` as the first-use fallback. `null` is the intentional "all agents" scope, not an absence.

Two surfaces are bidirectional. Direct navigation to `/agents/<agent>` or `/chat/<agent>` seeds the shared selection, and changing the sidebar selector rewrites the matching route: `agentPagePathForSelection` preserves the agent-detail subpath and returns `/agents` for a null selection, `newChatPathForSelection` canonicalises `main` back to bare `/chat`. Both navigations use `{ replace: true }` from `pickAgent` in `ui/src/components/Sidebar.tsx`. Ordinary pages keep the saved scope with no URL rewriting.

Route seeding lives in two helpers. `sidebarAgentIdForPath` matches `/agents/<id>` and `/chat/<id>` and is read at render by the sidebar, which is what closes the cold-start gap while a lazy page chunk loads. `initialSidebarAgentIdForPath` additionally matches an existing session route `/chat/agent/<id>/...` and is used by `SessionContext` at provider construction. `Index` also consumes each newly opened session route once: a specific saved scope moves to that chat's agent, then the consumed-session guard leaves later manual sidebar choices alone until another chat opens. The intentional all-agents scope is the exception and survives both existing-chat reloads and later chat changes.

New-chat rendering derives from this shared selection rather than the old once-per-`chatNonce` default-to-main effect. In `ui/src/pages/Index.tsx` the composed-for agent is resolved at render time in the `safeIndex` block (new-chat route, then session route, then active session, then shared selection), and `handleAgentSelect` passes the chosen agent into `resetChat` before mirroring it into the canonical URL. `AgentNamePicker`, the composer's `AgentSelector` and the clickable `LastUsedAgentsRow` cards all funnel through that one handler. `useStartAgentChat` (`ui/src/hooks/useStartAgentChat.ts`) does the same for the agent-page entry points. `resetChat(agentId)` sets an explicit agent and otherwise retains the established `main` fallback, but an implicit reset preserves `null`; the `typeof` guard also prevents a future `onClick={resetChat}` from smuggling an event object in as the id.

### Readiness gate

`resolveSidebarAgentScope` returns `{ agentId, ready }` and keeps "unresolved" distinct from the deliberate all-agents scope. Callers must neither display cached rows nor send `session_index.list` until it is ready. `useSidebarSessions` keys its cache on `"__pending__"` while unresolved, so no scope seed can leak in, and `doFetch` returns early with empty lists and `loading` true. Readiness means both that the agents monitor has loaded and that project membership has settled (`useProjectScopedAgentsState(...).ready` from `ui/src/hooks/useProjectLinks.ts`). An unknown deep link stays blank instead of falling through to unrelated chats, and the scope label shows "Loading agents..." rather than a wrong agent name.

A stale saved selection is cleaned up only after membership proves it invalid: the effect in `SidebarRecentChats` skips while a route agent is present, and falls back to `main` when `main` is in the project-scoped list, otherwise to `null`.

The fetch path guards responses twice, on the monotonic `fetchRef` id and on `activeScopeKeyRef.current !== scopeKey`, so a request in flight when the selector changes can never repaint the list. The coalesced trailing refresh calls `latestDoFetchRef.current()` rather than the closure that queued it.

### Gotchas

- `normaliseSidebarAgentSelection` coerces an unusable id to `main` but preserves `null`. Do not `??` a null selection into a default; that silently converts "all agents" into "main".
- Opening a chat synchronises a specific sidebar scope to that chat's agent once. A later manual sidebar choice stays authoritative on the same chat, and opening another chat may synchronise it again. The intentional all-agents scope is sticky across chat changes, ordinary new-chat resets and existing-chat reloads. Only an explicit agent choice or explicit agent route may replace it.
- `canChatWithAgent` excludes Engram while `canBrowseAgentSessions` admits it (`ui/src/lib/agent-detail-policy.ts`). The recent-chats list therefore filters with `filterSessionBrowsableAgents` and can scope to Engram read-only, whereas the nav "New chat" label filters with `filterChatCapableAgents`, and `newChatPathForSelection("engram")` falls back to `/chat`.
- `AgentDetail` publishes authoritatively only when `agentDetailAccess(agentId).showChat` is true, so `/agents/engram` scopes the sidebar purely through route seeding and never overwrites the persisted selection. A mistyped agent URL likewise never becomes shared state, because the page publishes only after the agent resolves.
- The sidebar reads the route with `sidebarAgentIdForPath(location.pathname, null)` for the chat list, so a route agent outranks the persisted selection there, while the nav label passes `selectedAgentId` as its fallback.
- `ui/src/test/sidebar-agent-scope.test.ts` is the unit gate for the helpers, and `ui/src/test/session-sidebar-agent-scope.test.tsx` covers reset persistence.

Full verbatim detail: an internal note "sidebar agent authority and reload readiness".

### Reserved route segments

Agent-route parsing has three outcomes: no agent intent, a reserved collection route, or a concrete agent id. `/agents/all` and `/agents/tag/*` are collection routes and must never seed `all` or `tag` as agent identities. Keep this distinction in the shared parser so direct navigation, sidebar seeding and detail-page resolution cannot disagree.

## History

- 2026-05-21: Created for URL-derived tabs and deep-link state.
- 2026-05-24: Added taskId-vs-session identity after Team tab selection reused the wrong key.
- 2026-05-29: Added JobSelector filter/count consistency rules.
- 2026-07-24: Folded the 2026-07-21 sidebar agent authority work. Reloading `/agents/engram` could paint `main` chats because `SessionContext` always started at `main` and the lazy `AgentDetail` route published its agent only from a post-resolve effect. The URL-only override was rejected; the current design is project-scoped persistence in `SessionContext`, route seeding for the two bidirectional surfaces, bidirectional picker navigation and a hard readiness gate before any `session_index.list` call. Recorded as the bounded exception to the "no route state in React state" rule.
- 2026-08-19: Added the global ProjectContext scope as a second bounded exception. One persisted tri-state replaces per-page All-projects switches; legacy URLs seed rather than own it, unresolved is a hard no-request/no-paint state, and existing chats are the deliberate exception to blank-chat restoration.

## Related

- an internal note
- [[session-index]]
- [[projects]]

## Search and one-shot kickoff state

Chats search keeps Project and agent as independent filters. Its existing `scope` parameter selects result type, so All-projects uses `projects=all`; do not collapse the two keys. Absence of `agent` means all agents, matching the picker, and browse mode carries Project scope.

Notification kickoff is one-shot router state even when the route already names the final chat. Consume it by replacing the same history entry without `kickoff`, latch it per path so auto-send props remain stable, and treat a queued browser outbox row as nonempty. See an internal note and an internal note events.
