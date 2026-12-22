> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# 2026-09-24: hung chat and stale locks (#778), folder chats vanishing (#779), vault-native acceptance env (#750)

Lane {bugs3}, round coordinated by {a80}. Three customer-facing issues checked for an existing fix first; none was fixed on main.

## #778: stale session locks are a symptom, not the cause of a hung chat

- `runtime/src/agents/session-write-lock.ts` is re-entrant within one process: `allowReentrant` defaults to true and `HELD_LOCKS` is process-wide (`resolveProcessScopedMap`). Every embedded turn runs in the gateway process, so a transcript lock held by a stuck turn cannot block the next turn in the same chat. Only `session-reset-service.ts` and `sandbox/registry.ts` acquire with `allowReentrant: false`.
- `removed stale session lock: ... (dead-pid)` at boot means the previous process ended with turns still inside their attempts and without a clean exit. The `exit` handler and the stop-signal handlers remove every held lock file synchronously, so a dead-pid lock is the footprint of a kill mid-turn. The boot sweep in `gateway/server-startup.ts` (`cleanStaleLockFiles`) is the existing self-heal.
- The lock's lease comes from the run timeout: `resolveSessionLockMaxHoldFromTimeout` over `resolveRunTimeoutWithCompactionGraceMs`, and the default run timeout is 48 hours (`agents/timeout.ts`). A contending acquirer also reclaims a lock older than 30 minutes (`too-old`).
- What actually bounds a hung turn: only the 48-hour run timeout, plus the provider first-content deadline (180 s, `provider-first-content-timeout.ts`), which clears on the first chunk. A stream that stalls after it starts, or a tool that never returns, holds the chat. The UI quiet-run watchdog in `useChatSync.ts` is deliberately non-destructive (only Stop aborts). `logSessionStuck` in `logging/diagnostic.ts` runs only when `diagnostics.enabled === true`, which is off by default, so a hang leaves no log line.
- The customer's boot showed a 56 s block in `extractOpaqueIdentifiers` (compaction path, #776). It is synchronous, so it cannot explain 10 hours with background work running, but it shows the chat was at its compaction threshold when it hung.
- Options written up on the issue: a mid-stream idle deadline on provider streams (re-arm the first-content deadline), a no-progress lease on the turn, and operator-visible stuck detection that survives a restart. Recommended the first and third. Left open for a product decision.

## #779: an opened chat vanished from its sidebar folder

- UI-only. Commit 1acad7dee (2026-09-15, first in 0.3.255) replaced the sidebar's `unreadOnly` boolean with the filter model and kept the cache's mark-read semantics on `narrowed` (`filterKey !== "all:any"`). The default filter `lead:any` is narrowed, so `markReadLocal` removed the opened chat from `SIDEBAR_SCOPE_CACHE` folder pages. `doFetch` reuses cached folder pages unless folder membership changed (`shouldPrefetchFolders`), so the next refresh showed the folder without it. Assigning another chat bumps the membership revision and forces a prefetch, which brought chats back.
- Nothing is nesting-specific: the first ten folders in tree order are prefetched and all of them are affected.
- The folder-pages hook and the Recent rows read the raw `filter.status`, so All with a remembered Unread (the Status axis greys without clearing) dropped an opened Recent row.
- Fix 6472124b6: `isUnreadOnlySidebarFilter` in `ui/src/lib/sidebarFilter.ts`, read through `effectiveSidebarFilter`, used by both hooks and the cache update. Not fixed: `sidebarScopeSeed(scopeKey, allScopeKey, narrowed)` still seeds a cold narrowed scope from the All scope's unread rows, a brief wrong paint when switching back from All.

## #750: acceptance fixtures refused on a vault-native install

- `SAFE_ARTIFACT_ENV` in `flowdown/runtime/artifact-runner.ts` refused `FLOWDOWN_ACCEPTANCE_AGENT_FIXTURES_JSON` and `FLOWDOWN_ACCEPTANCE_REQUIRE_AGENT_FIXTURES` on every profile except `legacy-compatible`, before the child spawned.
- The child never reads them: the gateway reads fixtures from `run.artifactSnapshot.env` (`flowRuntimeGateway.ts` `resolveAcceptanceAgentFixture`, `runtime/asks.ts` `resolveAcceptanceAskFlowFixture`). Fix 6780a1a9a strips them with the attempt id (`GATEWAY_ONLY_ARTIFACT_ENV`) before the child env is built.
- dev-host is `legacy-compatible` (`~/.openclaw/vault-installation.json`), so it cannot show this. The second test instance is `vault-native` / `managed-first-boot` and reproduced it through `flow.runs.start` with the fixture keys in the artifact env. Clean up a probe with `flow.runs.clear {workspaceId, flowName}`, then remove `/data/state/flowdown-app-data/<workspace>` and the probe cwd (the runner vendors `node_modules/flowdown-runtime` into it).

## Current retrieval

- an internal note
- [hung llm run watchdog](../../../concepts/problems/hung-llm-run-watchdog.md)
- [flowdown acceptance hardening](../../../concepts/decisions/flowdown-acceptance-hardening.md)
