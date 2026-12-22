# A sub-agent created with its compaction settings, and a session's last measured turn kept on its row

**Date:** 2026-11-13. Plan: an internal plan, task 5.3 and the storage half of task 4.1.

## Compaction settings at creation (task 5.3)

- **The parameter** is `compaction` in the one shape (`config/compaction-settings.ts`), on `teammate` with `action: "start"`, on `sessions_spawn` with `runtime: "subagent"`, and on the plugin runtime's `subagent.spawn` (`SubagentSpawnParams.compaction`, which `job_create` and `task_spawn_worker` reach). Its schema and its check are `agents/tools/compaction-settings-param.ts`: `compactionSettingsParameter(lead)` and `readCompactionSettingsParam`, which runs `applyCompactionSettingsPatch`, the applier `sessions.patch` runs, so a value it would refuse is refused before any session exists.
- **Where it is written:** `teammate` puts it on the `sessions.patch` that records the new session's parentage (`createTeamChatSession`, `team-chat/runtime-thread.ts`) with `initiatedBy: "agent"`, inside the rollback. `spawnSubagentDirect` writes it in a patch of its own straight after the first one, also with `initiatedBy: "agent"`, and deletes the half-made child when it is refused.
- **Refused:** on `teammate` actions other than start (`NON_START_FIELD_REFUSALS`), for an agent on another instance (`LOCAL_HAND_OVER_ARGS` in `remote-teammate.ts`), and on `sessions_spawn` with `runtime: "acp"`, since a harness compacts its own context. `/subagents spawn` offers no flag, as the plan has it.
- The new session is told as any settings change tells it: "Compaction settings changed by the agent: ...". The trigger and idle are stored and not read until the measured trigger (2.2) and the idle timer land.

## The stored last turn (task 4.1, storage only)

- `SessionEntry.lastTurn` (`StoredSessionLastTurn` in `config/sessions/types.ts`): `sessionId`; `turn`, the in-memory record's plain data (`toSessionLastTurn`); `skillsSnapshotFromRow` when the snapshot was the row's own and left out; and `request` (`SessionLastRequest`): `startedAt` (the reply's timestamp, set by pi-ai before the request is sent), `provider`, `model`, `api`, `authProfileId` (the account the run last used, `lastProfileId` in run.ts) and `promptTokens` (input + cache reads + cache writes, `derivePromptTokens`).
- **Written** by `persistSessionLastTurn` (`run/session-last-turn-store.ts`), one awaited call in run.ts beside the success path's `agentMeta`, after the run's last reply: one `mutateSessionStoreEntry` point write, only when the reply carries a provider count and a timestamp, only for a turn of its session (`isSessionTurnRun`), never onto a row whose `sessionId` moved. Never throws. The turn and the request are written together, so the stored shape is the one that made the cached request; the in-memory record is updated at dispatch, which can be a turn that then failed.
- **Read** by `loadStoredSessionLastTurn`, which `liveSessionCompactionDeps.readLastTurn` calls after this process's record, so `chat.compact` and `/compact` find it after a restart. `readStoredSessionLastTurn(entry)` refuses `other_transcript` (the row's `sessionId` changed) and `malformed`. `sessions.reset` keeps an allowlist of fields, and `lastTurn` is not on it.
- **Not built:** the idle timer. It should arm from `lastTurn.request` (start, route, size), take `route: { provider, model, authProfileId }` from it for `requestSessionCompaction`, and pass `turn` from the row or leave it to the deps. A compaction made after the last request does not change the record (compact-only, the separate compactor, or an in-turn one on the last reply), so the timer must compare the transcript's newest compaction with `request.startedAt` when it fires, or skip.

## Gotchas

- **Core tool schemas must stay union-free.** `pi-tools...adds-claude-style-aliases-schemas-without-dropping.test.ts` ("keeps raw core tool schemas union-free") walks `sessions_spawn` and others for `anyOf`/`oneOf`/`allOf`; Gemini's cleaner flattens a union to its first type and Vertex Claude rejects nested `anyOf`. `trigger` (`"full"` or `{ percent }`) is therefore `Type.Unknown` with a description, as `decide`'s `criteria` is, and `summary` is one object with both optional fields.
- **teammate's description budget** (`teammate-tool.test.ts`, now 4,650 characters) counts the tool's description and its top-level parameters' descriptions only; a nested object's own field descriptions are sent too and are not counted. The comment beside the ceiling says what they add.
- **`initiatedBy: "agent"` is not only a label.** On a patch carrying `model` it makes `sessions.patch` check the model as an agent's pin and stamps `modelInitiatedBy`. The spawn's first patch carries the operator's configured `subagents.model`, which is why the compaction patch is a separate one there.
- **The test sessions database is `:memory:` under Vitest** (`sessions-db.ts`, `sessionsDbPath`), so closing it loses every row. A restart test points it at a file first (`setSessionsDbPathForTests`), then `clearSessionStoreCacheForTest()` closes it, which is what a restart does to the store.
- A runEmbeddedPiAgent harness test has no session row unless it seeds one, as a dispatcher does before the run; without one `persistSessionLastTurn` writes nothing, which is why the 3.1 harness test is unaffected.
- `oxfmt` sorts imports, and an added `import type` between value imports is moved; run `oxfmt --check` on the changed files (the main checkout's `runtime/node_modules/.bin/oxfmt` works from a worktree) before committing.
- The secret scan flags `tokens: Type.Optional(...)`; an inline `/* secret-scan-ok -- token count */` before the value passes.

## Live checks owed

- An arc manager starts a worker with `teammate` `compaction: { idle: { enabled: true } }`: the worker's row has `compaction.idle.enabled: true` before its first turn (`sessions.list` or the row), and its first turn carries the "Compaction settings changed by the agent" system event. A value out of range is refused with no session made.
- After a turn on a chat on dev-host, the row has `lastTurn` with `request.provider`, `model`, `api`, `authProfileId` and `promptTokens` close to the turn's measured prompt. Restart the gateway, press "Compact now": `evt=compaction_request outcome=compacted by=cache_call`, no `evt=compaction_request_fallback`, and `evt=compaction_cache_call_attempt` with `expectedCache=warm` and `cacheRead` close to `prefix` when the cache is still warm.
- A chat reset after a turn: "Compact now" falls back to the separate compactor (`evt=compaction_request_fallback reason=last_turn_stale` before a restart, `reason=no_last_turn` after one), since the record belongs to the old transcript and a reset does not keep it.

Related: `engram/inbox/2026-11-12-compaction-outside-a-live-turn.md`, `engram/inbox/2026-11-12-session-compaction-settings.md`.
