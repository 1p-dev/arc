---
created: 2026-07-16
updated: 2026-10-19
---

# Active Agents Page

A Manage surface that shows only agents that are working right now, as separate full-width conversation cards rather than a table. Each card is a live view of one running conversation with a large agent avatar and identity on the left, the moving latest chat line in the centre, and conversation timing plus actions on the right. Selectors sit above the list. The operator can stop a run without deleting its conversation.

Full verbatim implementation detail lives in an internal note (`active agents page`).

## Routes and navigation

- Canonical all-project route: `/manage/active-agents/by-project`.
- Exact project route: `/manage/active-agents/by-project/<projectId>`. The project ID in the URL is authoritative and does not depend on the project selected in the header.
- `/manage/active-agents` redirects to the canonical grouped route.
- Query filters: `?agent=<agentId>` and `?sort=oldest`. Default sort is latest activity.
- Manage navigation includes Active agents on desktop and mobile.
- The Dashboard Live work card links its Agents figure to Active agents.
- The header resource panel links its Agents running row to Active agents. (In the same 07-14 batch the Resources dropdown was wired so Commands opens Active agents -- see [[composer-drafts]].)
- Site Assist registers the page as partial coverage and loads the new `ui-active-agents` platform skill.

## Card anatomy

Each active conversation is a separate responsive card showing: a 64px agent avatar, agent name and description, a running badge, the chat title, the latest durable user or assistant line, live assistant text whilst it streams, run duration, chat creation time, last update time, Open chat, and Stop agent. Multiple active run IDs for one session are presented as a single conversation card with a run count.

## Runtime authority and stop semantics

The gateway's in-memory `chatAbortControllers` map is the authority for this page. It is the same current-process map used by `sessions.abort`, so every returned run is genuinely active and stoppable. The persisted `active-runs.json` journal remains useful for restart diagnostics, but it can contain previous-process entries and must not drive a live operator list.

The new read RPC is `sessions.active`. It requires `operator.read`, validates an empty params object, and returns `{ ts, runs }`. Each run carries `sessionKey`, `sessionId`, `runId`, `agentId`, `projectId`, `startedAt`, and `origin`, and multiple run IDs for the same session are preserved. Protocol schema generation includes `SessionsActiveParams`.

Stop agent calls the existing `sessions.abort` method with the exact session key and every active run ID represented by the card, then removes the card optimistically after successful responses. This interrupts work but preserves the chat and any partial assistant reply. There is no delete, reset, or archive operation.

The `system.resources.status` running-agent count now derives from the same in-memory map and counts distinct agent IDs, so the dashboard and header figure align with this page instead of using the restart-diagnostic journal.

## Conversation enrichment and live updates

The UI first reads `sessions.active`, then batches the exact active session keys into `session_index.list` and `sessions.preview` requests. `session_index.list` now accepts `sessionKeys?: string[]`: it applies exact-key filtering before pagination and counting, deduplicates and trims keys, bounds one server query to 400 keys, and treats an explicit empty array as matching no rows. The UI chunks larger sets into batches of 400; preview requests are chunked into batches of 64. See [[session-index]].

Durable previews prefer the latest user or assistant item, with the indexed `lastText` as a fallback. Existing `agent` assistant-stream events provide the moving centre line; animation-frame batching prevents a React render for every stream event. Lifecycle, chat-completion, and session-change events trigger a short refresh, with a five-second polling fallback.

Project grouping uses the gateway project store for the session's authoritative project ID. Default Project remains a real project; the UI falls back to Global only when it receives an unresolved legacy project ID. See [[projects]].

## Platform skill changes

Added `plugin/skill-data/ui-active-agents/SKILL.md` documenting route construction, card meaning, Stop semantics, and assistant capability limits. Updated the Manage router, UI route catalogue, sitemap, header, layout, dashboard, agent, project, system, active-run, and Player One UI skills so agents can find and link the new page. The skills index rebuild completed with 343 bundled skills. See [[site-assist]].

## Verification and gotchas

The 07-14 implementation session passed UI/plugin/gateway TypeScript checks, the UI production Vite build (Active Agents emitted as a lazy route chunk), targeted UI ESLint (only the seven pre-existing `Layout.tsx` Fast Refresh warnings), active-run gateway tests (2), session-index tests (18, including exact-key filtering before pagination and empty-array behaviour), the active-conversation hook and page tests, dashboard/resource-panel/sidebar route tests, protocol schema generation, and the `sessions.active` scope assertion. The wider method-scope suite still has one unrelated pre-existing classification failure for `webhook.create`.

Gotcha: an initial session-index test invocation from the repository root failed because it did not load the test workspace aliases. Running it from `tests/` (the correct workspace context) passed all 18. This was an invocation issue, not a product failure.

No live tenant deployment or live gateway validation was performed in the implementation session.

## Related

- [[session-index]]
- [[projects]]
- [[site-assist]]
- [[composer-drafts]]
- an internal note
- [[agent-rpc-abort-broken]]

## History

- 2026-07-16: Created from the 2026-07-14 inbox note. Captured the Active agents Manage page: by-project routes and `?agent`/`?sort` filters, conversation-card anatomy, `sessions.active` read RPC and `chatAbortControllers` in-memory authority, `sessions.abort`-backed Stop-without-delete semantics, `system.resources.status` distinct-agent count alignment, `session_index.list` `sessionKeys` exact-key filtering plus preview batching, gateway-project-store grouping, the `ui-active-agents` platform skill, and the verification pass with its root-vs-`tests/` invocation gotcha.

## Preview line (2026-10-13)

The card's latest line is cleaned by `chatPreview` (an internal note): a control event reads as a summary ("Task completed: <title>") and is labelled by its source ("Job", "Coordinator", ...), never "You". `latestLine` is the newest line that still reads after cleaning, and the card shows "Waiting for the next update…" with no label when nothing reads. The preview box is opaque with the `shell-backed` square backing. Active Agents sits in the sidebar's Dashboard section since B65 (it left Manage), and the Active page itself retired into the dashboard's running list ([[dashboard-run-list]]).

## Turn queue surface

`sessions.active.queue` exposes executing and queued turn slots, positions, wait time and hold reasons from the global turn budget. The page includes operator Pause/Resume for background work; interactive turns remain dispatchable and reserved, while priority background work may reorder but never exceed the cap. Queue transitions can be shorter than a slow poll interval, so live probes sample densely. See [[resource-pressure-and-turn-budget]] and an internal note.
