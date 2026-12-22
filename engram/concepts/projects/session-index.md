---
created: 2026-03-17
updated: 2026-10-19
---

# Session Index

Gateway-owned SQLite projection of chat sessions. It provides structured metadata for listing, filtering and sidebar state without parsing transcript files; authoritative routing and titles remain in `sessions.db`.

## Why

The shared `SessionStore` gives exact session metadata, while transcript JSONL remains the content authority. A compact catalogue projection supports fast sidebar filters, pinning, unread state and previews. The standalone SQLite FTS5 search indexer handles full-text search through bounded gateway reader APIs and does not read this table directly for session content.

## Schema

Selected columns from `session_index` in the gateway-owned chat catalogue (`<state-dir>/1p.db`), accessed by the plugin through `player-one/plugin-sdk/chat-catalog`:

| Column | Type | Notes |
| -------- | ------ | ------- |
| `sessionKey` | TEXT PK | Stable session identifier (e.g. `agent:main:chat-1`) |
| `sessionId` | TEXT | Ephemeral UUID, regenerated on /new and /reset |
| `agentId` | TEXT | Owning agent, extracted from session key or hook context |
| `projectId` | TEXT | Denormalised Project key used by catalogue queries. |
| `title` | TEXT | Disposable mirror of the saved title in `sessions.db`. |
| `titleSource` | TEXT | Disposable mirror of the authoritative positive provenance: `user`, `auto`, `derived`, `system`, or NULL for unknown legacy. |
| `isPinned` | INTEGER | Synced from plugin's `pinned_sessions` table |
| `isArchived` | INTEGER | Archived catalogue state. |
| `unreadAgentCount` | INTEGER | Number of unread agent replies. |
| `pinLabel` | TEXT | Pin label if pinned |
| `kind` | TEXT | direct/group/global |
| `model` | TEXT | Last-used model |
| `messageCount` | INTEGER | Running count of messages |
| `durationMs` | INTEGER | Total session duration from `session_end` hook |
| `inputTokens` | INTEGER | Accumulated input tokens (DEFAULT 0) |
| `outputTokens` | INTEGER | Accumulated output tokens (DEFAULT 0) |
| `totalTokens` | INTEGER | Accumulated total tokens (DEFAULT 0) |
| `lastTurnPromptTokens` | INTEGER | Authoritative recent prompt size captured from gateway usage |
| `currentPreview` | TEXT | JSON for last open preview offer (`url`, `mode`, `workspaceId`); superseded by `panels`, converted once and kept a release for rollback |
| `panels` | TEXT | JSON for the chat's open tabs beside it (the runtime's `panels` service owns it, pushed as `panels.changed`); added in an `ensure...Columns` function so existing databases migrate, see an internal note |
| `firstText` | TEXT | First 4 non-empty lines of conversation |
| `lastText` | TEXT | Last 4 non-empty lines of conversation |
| `firstTextAt` | TEXT | ISO 8601 UTC timestamp of first text entry |
| `lastTextAt` | TEXT | ISO 8601 UTC timestamp of last text entry |
| `createdAt` | TEXT | When the session was first seen |
| `updatedAt` | TEXT | Last activity timestamp |
| `deletedAt` | TEXT | Legacy/cache exclusion marker; typed Trash owns deletion authority. |

Indexes cover agent, global and Project recency, updated recency, unread and pinned subsets, plus `(agentId, sessionId)` lookup.

## How it works

### Hooks (automatic, real-time)

Four Player One plugin hooks feed the index:

1. **`session_start`** -- upserts a row with `sessionKey`, `sessionId`, `agentId`, `createdAt`
2. **`before_message_write`** -- delegates to `indexTranscriptMessage` for user-facing text, first/last previews, message count, unread state and the update event. Derived-title candidates go through sessions.db authority; the hook does not author a catalogue-only title. Imported A2A writers use the same function without a local run.
3. **`session_end`** -- sets `durationMs` and final `messageCount` from the hook event.
4. **`llm_output`** -- accumulates `usage.input`/`usage.output` token counts via atomic `sessionIndexAddTokens()` increment. Does NOT emit domain events (too frequent).

The direct webchat `agent` RPC does not emit the channel door's `session_start`. Since 2026-09-25, `recordNewChatGeneration` calls `sessionIndexOnStart` after accepting a new generation (past rejection/model refusal), guarded by the current point-read session ID and with lineage. This fills the catalogue ID during the first turn instead of waiting for `llm_output` self-healing, which formerly made immediate Trash refuse `trash_chat_session_id_missing`. The write is best-effort with logged failure and existing output self-heal retained. A transcript may still not exist until run start; Trash uses its already-absent path then. Pin: `runtime/src/gateway/server-methods/agent.new-chat-trash.test.ts`.

### Imported A2A appends and titles

Imported agents have no local run, so neither the runner's message hook nor run-end auto-title scheduling can index their conversation. `sendA2aConversationMessage` and `appendA2aProjectedReply` explicitly call `indexTranscriptMessage` (`runtime/src/sessions/session-index-message.ts`) only for a newly appended row; retried sends and duplicate replies do not count again. Projected replies also call `scheduleAutoTitle`, the equivalent of a local run ending. The shared function retains the existing catalogue writer and title authority. Hosted chats and team rooms still use the local-run hook; system entries and transfer notices remain uncounted. See [[a2a-conversations]].

The September 23 missing-sidebar bug left imported chats with transcripts but zero count, empty preview and no title; sidebar inclusion requires at least one message. Such a row heals on its next message, not on startup or manual reindex: the count starts from zero without recounting old rows, the next user message supplies a derived title, and auto-title reads the whole transcript. This is distinct from the September 25 accepted-generation/sessionId fix above. Coverage: `runtime/src/a2a/conversation/imported-chat-catalogue.test.ts` and `runtime/test/a2a/conversation-round-trip.e2e.test.ts`.

### Pin sync

The existing `sessions.pin`, `sessions.unpin`, and `sessions.pin.update` gateway methods also update `isPinned`/`pinLabel` in the index.

Sidebar pin membership is the pin flag, never the stored per-scope order. `useSidebarSessions` must not key-shape-hide pinned chats that the ordinary Chats kinds query admits; hidden agents remain excluded. `useChatPinning` drops an optimistic pin once the chat is in neither list. Project and All projects order arrays are separate sorting preferences, so unranked pins sort first rather than disappearing below the six-row cutoff. These rules close both the vanished-pin/unpin reversal and cross-scope apparently lost pin.

### Deletion and Trash

`session_index.delete` rejects with `verified_trash_move_required`. `trash.move` performs group-aware reversible deletion and `trash.restore` restores it. Permanent deletion is move, `sessions.delete { key, purgeTranscript: true, sessionId, trashEntityType: "chat" }` for every linked session, then `trash.purge { type, key, verifiedSessionKeys }`; a purge without that proof correctly refuses. Callers must not mutate catalogue rows to bypass the lifecycle. Removal seeds the report-prune generation fence before proof disappears, protecting newer generations. See an internal note.

### Bulk re-index (manual)

The Settings > Search tab has a "Re-index All Sessions" button. This:

1. UI calls `sessions.list` to get all gateway sessions
2. UI passes the session array to `session_index.reindex`
3. Plugin bulk-upserts rows (inserts missing, updates metadata on existing)
4. Returns import count and updated stats

Existing sessions are NOT automatically backfilled on startup. The re-index button manually upserts the supplied metadata; it does not recount transcript content. In particular, `sessions.list` supplies no message count or preview by default and reindex retains the larger count, so it cannot repair the zero-count imported A2A rows described above.

Reindex is a sidebar-cache rebuild. It copies `title` and `titleSource` from the `sessions.list` projection of sessions.db authority and never authors a title.

## Helper-chat lineage and its backfill sweep

A chat's place in its spawn chain is derived in `runtime/src/sessions/session-lineage.ts`: `leadKey` (`spawnedBy` wins over `parentSessionKey`), `rootKey`, `depth` and `isHelper`, by a bounded `resolveLineageChain` walk (`MAX_LINEAGE_DEPTH`, cycle and cap handling, memoised). New chats are stamped at spawn time (`session-lineage-stamp.ts`, which reads the lead's row from its own per-agent store), and `chatKind` on `session_index` follows from the session key and depth (a helper is depth above zero). The team reads (`readSessionTeam` and `readSessionTeamTree` in `runtime/src/chat-catalog/session-team.ts`) and the sidebar's team rows depend on these columns.

Chats that predate stamping are filled by a versioned sweep, `runtime/src/sessions/session-lineage-backfill.ts` (meta keys `session_lineage_backfill:v3:cursor` and `:v3:done`). It runs once per install per sweep version, in bounded chunks (200) with a yield between chunks, resumes from its cursor after a restart, writes a done marker so later boots cost one meta read, and is re-armed by a reindex. v2 rooted a chat at any lead outside the chunk in hand and only ever filled empty rows, so a chain that crosses agents came out a level short for good (a coordinator job's chat at depth 1 under the job that opened it, its four helpers at 2, though the job is itself a helper of a main-agent chat). v3 (78adfb118, 2026-10-13) looks a lead up across the whole store and corrects a filled row that the chain disproves; a new version key makes every install sweep once more and the second pass writes nothing. A row's own stamp that the live chain disproves is counted and logged, not overwritten. Tests: `runtime/src/sessions/session-lineage-cross-store.test.ts`.

**The sweep does not run at boot.** `runtime/src/gateway/server-startup.ts` starts it on a timer, `LINEAGE_BACKFILL_BOOT_DELAY_MS = 60_000`, to stay clear of the boot tail, and harness gateways that skip channels skip it. So after a deploy that bumps the sweep version, the first minute of the new runtime still serves the old depths. A probe taken right then (the sidebar's team rows, the helpers map, a `sessions` read) shows stale lineage and reads as "the fix did not work". Wait for the log line `lineage backfill: N row(s) projected (M corrected) from S in C chunk(s), Xms`, which appears only when the sweep did some work, or for at least 60 seconds plus the sweep's own time, then probe, and still check the build identity. Chronology: [lineage v3 boot sweep](../../events/2026/10/2026-10-13-lineage-v3-boot-sweep-probe-timing.md).

## Gateway methods

| Method | Params | Returns |
| -------- | -------- | --------- |
| `session_index.list` | `agentId?`, `isPinned?`, `includeDeleted?`, `limit?`, `offset?`, `orderBy?`, `order?`, `slim?`, `minMessages?`, `includeTotal?` | `{ sessions, total? }` |
| `session_index.get` | `sessionKey` | `{ session }` |
| `session_index.search` | `query`, `agentId?`, `includeDeleted?`, `limit?`, `offset?`, `orderBy?`, `order?` | `{ sessions }` |
| `session_index.delete` | `sessionKey` | Rejects with `verified_trash_move_required`; use typed Trash methods. |
| `session_index.stats` | (none) | `{ total, active, deleted, pinned, byAgent, oldestAt, newestAt, totalInputTokens, totalOutputTokens, totalTokens }` |
| `session_index.reindex` | `sessions` (array from `sessions.list`) | `{ ok, imported, stats }` |

## UI

Settings > Search tab shows a Session Index card with:

- Stats: total, active, pinned, deleted counts
- Token stats row (total input/output/combined) shown when totalTokens > 0
- Oldest/newest timestamps
- Sessions by agent breakdown
- Refresh and Re-index buttons
- Re-index result feedback

## Title sync

The authority is the dedicated `title`, `titleSource` and `titleUpdatedAt` columns in `sessions.db`; these values are overlaid on `SessionStore` reads and never stored in `data_json`. Operator/UI writes use `sessions.title.set`, whose default source is `user`; internal writers use `SessionStore.setTitle`, whose default is `system`.

Current title flows are:

- **Auto-title**: the gateway schedules it after a clean web-chat or voice run,
  without a browser. `runtime/src/gateway/auto-title/titler.ts` resolves the `auto-title` route, tries at most three candidates per attempt and writes through `setAuthoritativeSessionTitle(source: "auto")`.
- **Sidebar/header rename**: submits `sessions.title.set` with source `user` only for a non-empty title differing from the opening value after trimming. `useInlineRename` blur and unchanged header-dialog Save write nothing; a same-text RPC would still change auto provenance to user and permanently block retitling. Changed user writes log client attribution, never title text. See [[chat-header-controls]].
- **Derived/system seeds** (session hooks, Forge, flow-editor and fork): submit candidates through `SessionStore.setTitle`; they cannot replace a protected title.

Synthetic and internal messages are not conversation. Title derivation, first/last previews and auto-titling skip `[[oc:*]]`, `[[e:*]]` and `internal_system` provenance until real user content appears. Voice sessions may start with a placeholder, but the first real utterance can replace a machine-owned placeholder.

Auto-title aggregates real user and assistant text across the turn because tool-heavy runs interleave text-less assistant tool-call messages. The sessions.db predicate provides at-most-once behaviour rather than relying on a client flag.

Title ownership is enforced server-side through positive provenance:

- `user`: explicit human rename; machine writers must never replace it.
- `auto`: LLM auto-title; keeps at-most-once auto-titling.
- `derived`: cheap first-message/channel-key title; machine writers may replace.
- `system`: placeholders and copied titles such as "New Agent" or "Edit: ..."; machine writers may replace.
- NULL: unknown legacy; machine writers must not touch it.

Any non-user write (`auto`, `derived` or `system`) lands only when the title is empty or owned by `derived`/`system`. A user write always lands; only a user-sourced blank clears title and provenance, while blank machine writes are ignored. Absence of provenance means "unknown", not "safe to replace"; this protects titles manually renamed before the provenance column existed.

The authority write mirrors the resulting title and provenance into `session_index` and updates a pinned `pinLabel` without changing either store's activity timestamp. If the mirror fails, the exact sessions.db title snapshot is restored. The existing `session_index.updated` title event remains the UI refresh bridge.

### Live folder-title cache

Folder membership after mark-read follows `isUnreadOnlySidebarFilter(effectiveSidebarFilter(...))`, not a generic `narrowed` flag: the default Lead view is narrowed but is not unread-only. Reusing those wrongly pruned cached pages made an opened chat disappear until a membership change forced prefetch. The separate cold narrowed-scope seed from All's unread rows remains a brief wrong-paint gap; the mark-read fix does not close it. [Folder-cache diagnosis](../../events/2026/09/2026-09-24-hung-chat-locks-folder-cache-flow-env.md).

Folder-chat titles are cached independently from the canonical title store. A `session_index.updated` event carrying a title payload patches the matching cached row in place, and the direct rename response does the same immediately. Do not refetch every folder merely to reflect one rename, and do not wait for a full reload to replace a stale title.

### Agent-facing title read (2026-07-13)

`oc_sessions_list({ includeDerivedTitles: true })` reads the saved title directly from the SessionStore projection and returns both title forms:

- `title`: the canonical saved sessions.db title, when one exists.
- `derivedTitle`: a title derived from session metadata or the first real user message, when one can be derived.

The fields stay distinct; a missing saved title does not overwrite or hide a derived one. No plugin title-enrichment RPC is involved.

## List and history inspection performance

Large `sessions.list` calls use the relationship index rather than repeatedly traversing parents, reuse a bounded usage cache, and yield cooperatively every 64 rows. Those three controls keep a large session catalogue from monopolising the event loop.

ACP history inspection issue #299 was not reproducible after the session-list and memory-retainer fixes. ACP assistant rows may legitimately lack `turnNo`, and a missing transcript must return an ordinary empty result or error rather than restart the gateway. One inefficiency remains: an unbounded `sessions_history` request can read far more transcript data than it returns. Treat that as waste to bound, not evidence of the original crash. See an internal note and an internal note events.

## Cache Boundaries

Session-index columns are caches, not source of truth. If a feature depends on exact transcript state, read the transcript/JSONL or Player One status path rather than trusting a denormalised column.

Authoritative context-token counts live in Player One status, not cumulative input-token totals. Cumulative input tokens are lifetime usage, not current prompt size.

The context gauge reads the server-computed `session_index.context_usage` (backed by `getSessionContextUsage`) for the **numerator**. The original rule that it also take the denominator from the gateway-resolved per-session context window, and never recompute fullness from the composer's selected model, was **superseded 2026-07-21**: the denominator now follows the settled active model, with the recorded session window as fallback. See "Context gauge denominator" below.

Large chat-history loads should be measured before optimisation. Pagination and byte-offset indexes help only once logs show transcript parsing or payload size is the bottleneck.

The gateway session store is shared SQLite behind `SessionStore`; `session_index` is a chat-catalogue projection. Do not repair a missing store entry by writing dead per-agent `sessions.json` files. Native `chat.fork`, `chat.deleteMessage` and `chat.rewind` handlers update authoritative services through their facades, then maintain the catalogue and publish the existing update event.

When a session mutation spans both `sessions.db` and `session_index`, surface the affected-row signal all the way up. Deletion uses verified, group-aware Trash operations and can distinguish `alreadyAbsent`; a no-op is not success merely because an RPC returned without throwing.

Small per-session UI state that the UI already fetches on open, such as the last current preview, can live in `session_index`. Prefer O(1) catalogue metadata over adding custom fields to the gateway session record unless the field is true session authority.

- `runtime/src/config/sessions/sessions-db.ts`: dedicated title columns and provenance predicate.
- `runtime/src/config/sessions/store.ts`: authority-first write, catalogue mirror and compensation.
- `runtime/src/gateway/server-methods/sessions.ts`: `sessions.title.set` operator method.
- `runtime/src/gateway/auto-title/titler.ts` owns automatic titles;
  `ui/src/components/Sidebar.tsx` and `ui/src/monitors/hooks.ts` retain user writes.

### Context gauge denominator follows the active model (2026-07-21)

Superseded the earlier "server owns both halves of the fraction" rule, which produced a stale denominator across model switches. Live evidence: an old, structurally valid chat had last completed a Claude Opus turn with a 1,000,000-token window and 504,067 prompt tokens. Its next request selected `openai-codex/gpt-5.6-terra`, catalogue window 372,000. The runner correctly began threshold compaction immediately because the existing prompt already exceeded Terra's window, but the gauge divided 504,067 by the session store's recorded 1,000,000 and read roughly half full. That record described the last *completed* Claude turn while the active request was already on Terra. A stale denominator, not transcript corruption and not premature compaction. (A gateway restart then interrupted that compaction before an end event was written, leaving a durable `running` status in the transcript; interrupted durable-status reconciliation is a separate concern from the gauge maths, see an internal note.)

Current behaviour in `ui/src/components/chat/ContextUsageIndicator.tsx`:

- Numerator stays the server-computed `usage.effective` from
  `useSessionContextUsage(sessionKey)` -> the `session_index.context_usage` RPC (registered in `runtime/src/gateway/server-methods/session-index.ts`). The server still owns "how big is the prompt". `usage.effective <= 0` means the server refused to trust any figure, so the gauge hides rather than showing a misleading 0%; it self-heals on the next turn.
- Denominator is `activeModel?.contextWindow ?? usage.contextWindow`. The active
  model comes from `useChatModelOptional()` (`activeModel ?? effectiveModel`), is split with `splitModelRef()` and resolved through the lightweight `useSingleModelLookup(provider, modelKey)`. The recorded session window is only the fallback when no catalogue row is available.
- Nothing renders until `activeModelReady`, which is `chatModel.modelReady` plus
  `activeModelLookup.settled`, so the gauge cannot briefly repaint with the previous model's window during a switch.
- The tooltip's Model line follows the same active model
  (`activeModel?.name ?? activeModelKey ?? usage?.model`), not the last completed session model.
- Percentage is clamped at 100, so an over-window thread pins the ring full.

The legacy path (no `sessionKey` prop) still derives both halves client-side via `pickEffectiveTokens()` over the `SessionRow`. See [[model-selector-ui]] for `ChatModelContext` itself; full detail in an internal note (`context gauge active model window`).

Regression cover: `ui/src/test/context-usage-indicator.test.tsx` asserts the 504,067-token Claude-to-Terra switch reports `504k / 372k (100%)` and labels `GPT-5.6 Terra` before Terra completes a turn.

## Slim mode and performance options (2026-03-23)

Three options added to `session_index.list` for lighter payloads:

- **`slim: true`** -- returns only 12 columns the sidebar needs: sessionKey, sessionId, agentId, title, isPinned, pinLabel, kind, model, lastText, lastTextAt, updatedAt, createdAt. Drops: firstText, firstTextAt, messageCount, durationMs, inputTokens, outputTokens, totalTokens, deletedAt.
- **`minMessages: N`** -- filters sessions with `messageCount < N` in the SQL WHERE clause. Sidebar uses `minMessages: 1` to skip empty sessions.
- **`includeTotal: false`** -- skips the COUNT query entirely (`total` omitted from response). Sidebar never used it.

Sidebar passes all three: `slim: true`, `minMessages: 1`, `includeTotal: false`.

## UI migration to session_index.list

All session-listing hooks migrated from `sessions.list` to `session_index.list`:

- **`useSidebarSessions`** (Sidebar.tsx) -- single RPC call instead of one per agent
- **`useAgentSessions`** (hooks.ts) -- server-side pagination via limit/offset (was client-side slicing)
- **`useRecentSessions`** (hooks.ts) -- optional agentId filter, single call
- **`useAllSessions`** (hooks.ts) -- single call with limit 200
- **AgentDetail.tsx** -- inline `sessions.list` call replaced

A mapper function `indexRowToTagged()` converts `SessionIndexRow` to `TaggedSessionRow` so all downstream components work unchanged.

### Remaining `sessions.list` calls (intentionally kept)

- `reindexSessions()` in jobsApi.ts -- needs raw gateway data for bulk import
- `DebugSessions.tsx` -- dev-only debug page uses `debug.session.list`
- Pin/unpin/patch mutations -- write operations, not listings
- `sessions.usage` -- analytics, separate concern

## Chat history management RPCs (2026-03-25)

Three message-level operations on session transcripts:

| Method | Params | Returns | Notes |
| -------- | -------- | --------- | ------- |
| `chat.fork` | `sourceSessionKey`, `transcriptSeq?` | `{ sessionKey, sessionId, projectId, title, messagesCopied }` | Copies the coherent JSONL path into a fresh session, creates the sessions.db row, inherits the Project and seeds title authority. |
| `chat.deleteMessage` | `sessionKey`, `transcriptSeqs: number[]` | `{ ok, messagesRemaining }` | Removes entries by transcript seq and rewrites the coherent tree. |
| `chat.rewind` | `sessionKey`, `transcriptSeq` | `{ ok, messagesRemoved, messagesRemaining }` | Rewrites the transcript to the coherent path ending at the seq cutoff. |

The three unshadowable WRITE methods live in `runtime/src/gateway/server-methods/chat-mutations.ts` and serialise in the canonical session lane. Fork publishes a transcript `replace` invalidation for the new file; delete and rewind publish `rewrite` only after the durable rename. All three preserve the existing `session_index.updated` actions (`fork`, `message_delete`, `rewind`), which drive UI refresh and the indexer's bounded single-session resync.

### Fork sidebar visibility (2026-07-20)

The native fork handler seeds `messageCount`, `lastTextAt` and `updatedAt` through the gateway chat-catalogue service before publishing its single existing event, so a copied chat immediately satisfies the sidebar's `minMessages: 1` filter. It also writes the authoritative fork title through `SessionStore.setTitle({ publish: false })`, then emits exactly one `fork` event after Project inheritance and catalogue projection are complete.

## Domain events

`session_index.updated` domain event emitted on the gateway's domain event bus (`runtime/src/infra/domain-events/`):

- Emitted from: `session_start`, `session_end`, `before_message_write`, pin/unpin/pin_update, typed Trash move/restore/purge, `session_index.reindex`, `sessions.title.set`, `chat.fork`, `chat.deleteMessage`, `chat.rewind`
- NOT emitted from `llm_output` (too frequent)
- UI can subscribe via `useOrchestrationEvents()` and filter for `session_index.updated` to auto-refresh session lists
- Event type and entity type in `runtime/src/infra/domain-events/types.ts`; publisher in `runtime/src/infra/domain-events/publishers.ts`
- An INTERNAL passthrough session key is suppressed by the publisher: those runs are hidden from every list, so the list refetch and the transcript reingest they would drive are pure waste. The exception is `agent:passthrough:aa:*`, a chat the operator started from the chat UI in passthrough mode: it is listed and opened like any other chat, so it publishes. `isOperatorPassthroughSessionKey` in `runtime/src/agents/policy/system-agents.ts` is the one predicate that separates them, and the retention reaper reads the same one

## Key files

| File | Purpose |
| ------ | --------- |
| `runtime/src/chat-catalog/session-index.ts` | All index read/write functions |
| `runtime/src/chat-catalog/store.ts` and the chat-catalogue plugin SDK | Schema/access boundary for `session_index` in `1p.db` |
| `plugin/index.ts` | Hook and plugin gateway-method registrations |
| `runtime/src/config/sessions/sessions-db.ts` | Authoritative title columns and provenance writes |
| `runtime/src/gateway/server-methods/chat-mutations.ts` | Native fork/delete/rewind handlers |
| `ui/src/gateway/jobsApi.ts` | UI API wrappers (types + methods) |
| `ui/src/pages/Settings.tsx` | Settings > Search tab UI |
| `runtime/src/gateway/auto-title/titler.ts` | Routed title generation + sessions.db authority write |
| `ui/src/monitors/hooks.ts` | Manual rename through `sessions.title.set` |

## Title humanisation (2026-03-19)

`humaniseSessionKey()` converts raw channel session keys into readable titles:

- `CHANNEL_LABELS` map covers telegram, whatsapp, discord, signal, slack, messenger, sms, email, matrix, irc, xmpp
- On `session_start`, seeds a humanised title via COALESCE (does not overwrite manual renames or auto-titles)
- `isBadTitle()` now catches bare numeric IDs (common for Telegram chat IDs)
- Remainder after channel prefix: hyphens/underscores replaced with spaces, title-cased
- Agent keys (`agent:*`, `aa:*`) excluded -- they have their own handling

## Unread thread state (2026-07-12)

Unread is **UI-only per-session metadata** and belongs in the plugin's `session_index`, not in transcript content or the authoritative gateway routing store. It is a first-class gateway surface via `session_index.list`, `session_index.markRead`, `session_index.updated` and the lightweight `session_index.read` event. Full detail: an internal note (`unread thread state`); design in an internal plan.

- Authoritative state is an integer `unreadAgentCount`, not a read timestamp (Player One has
  one operator identity per tenant; the questions are whether new assistant info exists and how many visible assistant items arrived). The `unread` boolean is a compatibility projection; existing rows default to zero (read).
- `before_message_write` (and the direct `chat.appendMessage` path) checks dynamic
  webchat presence in memory and **atomically increments** `unreadAgentCount` in the same SQL update that records the message. Internal/system rows, synthetic events, tool-only records and non-assistant roles do not alter it. Dynamic presence is distinct from the key-derived surface baseline: a webchat-born session is not "watched" unless a browser has it open.
- The existing `surface.presence` attach marks a row read (no new navigation RPC);
  refresh does so only when re-registering missing presence after restart/expiry. Ordinary presence heartbeats do no DB work.
- Mark-read emits `session_index.read`, consumed **only** by the sidebar; it does not
  trigger chat-history refreshes, search re-indexing or other list consumers.
- Sidebar `Unread only` control sits on the first recent-chat separator; the recent
  query applies `unread: true` + `isPinned: false` before pagination; the pinned section is never filtered (pinned rows show the count and fill their pin icon when unread). Unread non-pinned chats get a solid message icon + count badge capped at `99+`. The active row is treated as read immediately.
- Search page Chats scope exposes combinable, URL-backed `Pinned` and `Unread` filters
  reusing the same session-index point lookups already used for title enrichment (no new request fan-out).
- A partial SQLite index covers only `unreadAgentCount > 0 AND deletedAt IS NULL`,
  ordered by `lastTextAt`. Overhead: no added DB call on the reply path, no transcript scan, one small integer per row in the list payload.

## Gateway-owned auto titles

Automatic titling requires real user and assistant text and at least 100 words. It reads a bounded transcript head (200 rows / 512 KB), keeps user and existing auto titles, and uses one in-flight task per chat, two globally, with three attempts and backoff. `session.autoTitle.enabled` defaults on. A chat whose first qualifying words fall beyond that head remains a known gap. The removed UI hook waited for passthrough events deliberately suppressed by the gateway. The first server implementation's primary-only route worked on one host but failed on another; chain fallback and visible failure logging corrected it.

## History

- 2026-03-17: Initial build (schema, hooks, gateway methods, settings UI, re-index)
- 2026-03-17: Title sync added (UI-level wrap of sessions.patch)
- 2026-03-17: Token counts (inputTokens/outputTokens/totalTokens columns, llm_output hook, stats UI)
- 2026-03-17: UI migration -- all session listing hooks switched from sessions.list to session_index.list; indexRowToTagged mapper
- 2026-03-17: Title import fix -- reindex passes includeDerivedTitles and maps label/displayName/derivedTitle into title
- 2026-03-17: Domain events -- session_index.updated event type; emitted from all write operations except llm_output
- 2026-03-19: Title humanisation -- humaniseSessionKey() for channel sessions (Telegram, WhatsApp, Discord, etc.); isBadTitle catches bare numeric IDs
- 2026-03-23: Slim mode + performance options -- slim (12-column select), minMessages filter, includeTotal opt-out; sidebar uses all three to reduce WS payload
- 2026-03-25: Chat history management -- chat.fork, chat.deleteMessage, chat.rewind RPCs; all emit session_index.updated events; search indexer compatibility (scheduleSessionReindex for non-delete actions)
- 2026-03-29: Seq-based addressing -- replaced positional index params with transcript `seq` numbers from `__openclaw.seq` metadata; fixes divergence caused by tool-result pairing, consecutive-assistant merging, system/compaction messages, and message windowing; legacy positional fallbacks kept
- 2026-03-31: Title sync corrected -- all title storage is plugin SQLite only (no sessions.patch); chat header refresh via useOrchestrationEvents listener on session_index.updated events
- 2026-04-01: Pin-label sync -- setTitle also updates pinLabel when isPinned; display priority swapped to title || pinLabel; duplicate elimination in sidebar
- 2026-06-02: Added cache-boundary rule, authoritative context-token source, and chat-history load measurement guidance.
- 2026-06-16: Added boundary with the shared SQLite `SessionStore` authority.
- 2026-06-19: Added title ownership/reindex rules, current-preview metadata,
  context-usage authority, and delete affected-row reporting.
- 2026-06-25: Added server-side manual-title provenance guard for auto-title.
- 2026-07-01: Auto-title trigger made robust for tool-heavy turns and moved
  "already titled" idempotency to server state.
- 2026-07-02: Positive `titleSource` provenance superseded boolean title flags;
  NULL legacy rows are protected from machine rewrites.
- 2026-07-11: `projectId` added as an indexed query mirror (authority is the
  gateway's `session_projects`); reindex omits it so it cannot erase assignment. See [[projects]].
- 2026-07-12: Unread thread state — `unreadAgentCount` integer, `session_index.read`
  event, partial unread index, sidebar/search `Unread` filters.
- 2026-07-13: Agent-facing title read — new `session_index.titles` batch RPC
  (exact-key PK lookup, 400-param chunks, `operator.read`) lets `oc_sessions_list({ includeDerivedTitles: true })` return distinct `title` (saved) and `derivedTitle` (gateway) fields; enriches only visible rows, fails open when the plugin method is absent. See [[projects]].
- 2026-07-20: Fork sidebar visibility -- `sessionIndexOnFork()` seeds
  `messageCount` and `lastTextAt` during `chat.fork` so the new chat clears the sidebar's `minMessages: 1` / `lastTextAt` ordering the moment it is created; monotonic and retry-safe.
- 2026-07-21: Context gauge denominator moved to the settled active model in
  `ChatModelContext`, superseding the rule that the UI must never recompute fullness from the composer model. The server value stays the numerator, the recorded session window becomes the fallback, and the gauge stays hidden until the single-model lookup settles so no stale window paints mid-switch.
- 2026-08-02: Moved saved-title authority and provenance into dedicated sessions.db columns; retired `session_index.setTitle` and `session_index.titles`; made the chat-catalogue row a rebuildable mirror; and moved fork/delete/rewind into native gateway handlers.

## August Project, sender and bulk-read behavior

Opening a chat adopts its authoritative Project once through the shared index cache while preserving later manual Project selection. Out-of-band HTTP turns have no Project inheritance from their agent and default unless explicitly assigned through the Project RPC boundary.

Direct ingress is sender-specific regardless of retired DM-scope settings. Stable provider peer identity forms the account-scoped session key; a blank explicit peer gets a fresh unidentified key, and bindings may change the agent but not collapse the sender. Existing mixed main transcripts remain intentionally unmigrated because mutable delivery metadata cannot prove ownership.

`session_index.mark_all_read` performs one scoped update, supports a dry run for the real confirmation count, excludes archived/trashed rows, and emits one `session_index.read_scope` event rather than one event per chat. See an internal note events.

September reconciliation: an internal note.
