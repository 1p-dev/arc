# Side calls follow the chat's account pool (16 Dec 2026)

Frank, 14 Dec 2026: each project's work is paid only from its own accounts; payment follows the chat's project. Before this change the provider access seam had no pool input, so web search, the decision model, embeddings, images, media and speech paid from Default Pool even inside a chat turn whose project has its own pool.

## The rule

- The pool a run resolved rides the turn context (`TurnUseContext.poolId`, `sessions/turn-use-context.ts`; `"default"` for Default Pool, absent when no pool is known). It travels exactly as the turn's flags do: held by `runInTurnUseScope`, captured at the call and entered again inside a lane's task (`run.ts`, `compact.ts`), handed back through `onTurnUseContext` to a caller outside the run (spoken replies, inbound media and voice notes, Auto's ask, `/btw`, titles).
- `run.ts` takes the pool from the run's own `poolId`; every other builder of a context (`readTurnUseContextOfRun`, `readSessionLastTurnUseContext`, the harness and ACP doors, a phone call, dictation, the MCP door) takes the caller's resolved pool or reads the session's as its chat does (`agents/routing/session-pool-scope.ts`). A read that fails reads `__unreadable__`, which refuses every stored account: an absent pool never means another pool.
- A scope's pool is the first one known: a call inside a run never moves to another pool by what it passes, as it never widens the run's flags.
- `accountFromStore` passes the pool to `selectAuthProfile`, and chat's key lookup (`resolveApiKeyForProvider`) reads the turn's pool when the caller names none, so the key of the pool's own account resolves. `judge()` and the search ranker read the scope; the ranker also takes the helper context's pool when the scope has none (`withHelperPoolScope`).
- A pool that holds none of the provider's accounts, or has the kind switched off, answers the new reason `not-in-pool` (never `not-connected`). Each kind runs its existing refusal fallback; the sentence names the account and the pool for the turn's own person and gives an outsider the reason only. An unreadable pool answers `unavailable`.
- No pool known (an unknown turn, `OUTSIDE_ANY_TURN` operator doors) keeps Default. Nothing new fails closed.
- The opened embedder of the chat-meaning query is cached per pool.
- `usage_events.pool_id` (nullable, additive) records the pool that paid, from the call or the turn's scope, so a roll can be checked from the records.

## Traps

- The scope is lost across command lanes and in-process gateway calls: capture at the call, enter inside the task. `turn-use-scope.pool.test.ts` holds a busy lane.
- Test every case with `poolId: "default"` as well as a named pool; a test store whose accounts are not in the pool makes `not.toContain` pass vacuously, so assert the in-pool account does appear.
- "In this pool" is the selector's own answer: the seam asks the account order with the turn's pool (what `selectAuthProfile` reads), and refuses `not-in-pool` only when that is empty while the provider's accounts, ordered with no pool's list, are not. A separate read of the pool's `accountOrder` missed Default's managed-infrastructure keys (no pool row holds them) and refused them on every single-pool install.
- The media walk (`runWithImageModelFallback`) orders with the turn's pool too: otherwise a named pool's refusal from the key door is reported against Default's first account, which an `auth` failure benches.
- The side-call guard (`side-call-turn-context.guard.test.ts`) says how each class of caller gets its pool.
- Tests need Node 22 (`node:sqlite`): on Node 20 the routing store is unavailable and many seam tests read as unavailable at base too.
