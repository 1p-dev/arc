---
date: 2026-11-12
topic: A tool call a gateway restart cut off reads as the restart (gateway-restart wire stamp in the transcript repair); 1p memory status creates no index (existingIndexOnly); the agent page has no Make main agent button
---

# Small fixes (2026-11-12)

Arc lane. The Make main agent removal is recorded in an internal note. The flaky `agentsDirFingerprint` test (it compared a directory's mtime within one clock tick) was fixed the same hour by the providers lane in `ebf423dae0`, by starting each step from the epoch; this lane's own fix for it was the same idea and was dropped on the rebase.

## A restart mid tool call reads as a restart

When dev-host restarted at 17:21:30Z (deploy 28) while main ran `exec` on a Sidekick node (chat `agent:main:aa:78635b86-...`), the next turn's history held a synthetic result for that call: "missing tool result in session history; inserted synthetic error result for transcript repair". The model coped (it said the gateway restarted during `apt-get update` and checked), but the text reads as damage to the history.

Where it comes from: `repairToolUseResultPairing` in `runtime/src/agents/session-transcript-repair.ts`, at replay (`sanitizeSessionHistory`, then `wrapStreamFnSanitizeMalformedToolCalls`). It is not persisted: the transcript on dev-host has no such text. A restart loses `session-tool-result-guard`'s in-memory pending list, so the guard's own flush (the other caller of `makeMissingToolResult`) never ran, and the run was recorded as a `player-one:prompt-error` custom entry (`error: aborted`) followed, on boot, by the typed `gateway-restart` entry (`data.runId`, `interruptedAt`, `restartId`, `rootRunId`).

The fix: a tool-use turn whose span (the messages after it, up to the next assistant message) holds a `gateway-restart` entry gets "The gateway restarted while this tool call was running, so its result was lost. It may or may not have finished: check what it did before relying on it, or run it again." Any other missing result keeps the old text. The result is still `isError: true`.

How the entry is recognised: by type, never by its English text. Live and raw it carries `playerOneSystem.type`; once `prepareSystemMessagesForModel` has converted it (which deletes `playerOneSystem`), it carries the new wire stamp `GATEWAY_RESTART_WIRE_STAMP` (`playerOneGatewayRestart`), the same pattern as the pinned-files, context-notice and agent-turn-context stamps. `isGatewayRestartMessage` in `system-message-context.ts` answers for both shapes. The stamp is wire-only: serializers rebuild payload messages, so it reaches neither a provider nor the transcript. In `sanitizeSessionHistory` the conversion and the repair run before any user-turn merge, so a merge cannot lose the stamp on that path.

Both causes (`interruptedBy: "restart"` and `"stop"`) write the same entry type, so a stop that the operator later started again reads as "restarted" too. The data (`interruptedBy`) does not survive conversion; if the wording ever has to differ, the stamp would have to carry it.

## `1p memory status` creates no index

`1p memory status --deep` with no `--agent` looks at every agent, and looking at an agent opens its store, which creates `<state>/memory/<agent>.sqlite` and its tables: an empty index file for each agent that had none, from a read-only command.

`getMemorySearchManager` takes `existingIndexOnly`, and `MemoryIndexManager.get` throws `No memory index yet for agent "x" (...). Status does not create one; run "1p memory index" to build it.` when the file is not there (the entry point turns it into `{ manager: null, error }`). `runMemoryStatus` sets it for everything except `--index`, the one run meant to build an index. With `--json` an agent with no manager is an entry, `{ agentId, skipped: <reason> }`, and not a log line, so the output stays one document (the "memory search disabled" case moved with it).

Why not make the `status` purpose itself refuse to create: the `memory_get` tool reads a file through a status manager and needs no index, and `manager.read-file.test.ts` and `manager.get-concurrency.test.ts` build one in an empty directory. The QMD status manager already creates nothing. Not changed, noticed: `1p status` (`status.scan.shared.ts`) inspects an agent's store when it has an explicit `memorySearch` config even if the file is missing, and would create it the same way.

Test: `runtime/src/cli/memory-cli.status-readonly.test.ts` runs the real memory modules on a temporary state directory and asserts no `memory` folder or file appears.
