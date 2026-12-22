# Team hook: scoped, coalesced refetch on session-index events (2026-09-15)

Operator ruling 2026-09-15: "make ABSOLUTELY SURE we dont cause websocket overhead now, causing weird triggers everywhere, lots of requests, refreshing/repaints happening all the time." Lane `fix-team-hook-overhead`, branch `lane/fix-team-hook-overhead`.

## What was wrong

`ui/src/hooks/useSessionTeam.ts` (the one fetch behind the agent strip, the sidebar team rows, the Show helpers icon and the tree modal) invalidated its `session_team.get` query on EVERY `session_index.*` event, unscoped and uncoalesced. The reason given in the code was real: a helper that has just been spawned is not in the cached team, so the event announcing it names a key the hook has never seen. The cost was one request and one strip repaint per message written anywhere on the instance, once 9a3894104 made the answer visible.

## The mechanism now

Runtime: the `message` and `session_start` `session_index.updated` events carry `leadKey` and `rootKey` (`runtime/src/sessions/session-index-hooks.ts`). On the message path `sessionIndexOnMessage` returns `{ titleCandidate, leadKey, rootKey }` from the point read the title decision already made, so the turn path gains no statement. Internal entries (`internal_system` provenance, synthetic runtime text) take no read and carry no lineage; the helper's first real message brings it in. Other producers (title writes, pin, archive, trash, adopt) carry no lineage and are caught only when they name a key the cached team holds.

UI: only `session_index.updated` can change a team (a team row carries no read state, so `session_index.read` and `read_scope` are ignored). It counts when `entityId` is the open chat, a member the cached team holds (lead chain, current, active helpers), a bulk key (`*` or none), or when `payload.leadKey` is the open chat or a member, or `payload.rootKey` is the open chat. Matching events are coalesced by one timer per chat per gateway (`TEAM_REFRESH_WINDOW_MS` = 1 s, mirroring `scheduleSessionGroupRefresh` in `monitors/hooks.ts`) with `cancelRefetch: false`, so a fetch in flight is reused.

Why 1 s: the orchestration event tail polls every 2.5 s (`ui/src/gateway/orchestrationEvents.ts`), so a streaming turn's events land in the browser as one synchronous batch; any window shorter than the poll merges a whole batch into one request, and 1 s is the shortest of the allowed 1 to 2 s, so a new helper shows about a second after its event arrives. Bound: at most one `session_team.get` a second per open chat however busy the team.

Structural sharing: the queryFn returns plain JSON, so react-query keeps `team` referentially stable for an unchanged answer and `AgentSlider`'s `members`/`children` memos do not re-run. Pinned by `expect(result.current.team).toBe(before)` in the events test.

## Tests and how they were proven

`ui/src/test/use-session-team.events.test.tsx` (fake timers, a bus in place of `getOrchestrationEventStream`): 20 unrelated events in a second is 0 requests; 20 member events is 1 request exactly when the window closes and the same team object; a never-seen helper whose payload names this chat as lead is 1 request. Run against the previous hook copied from HEAD: the two burst cases fail, the new-helper case passes, so the suite guards what it claims. `runtime/src/chat-catalog/session-index.message-lineage.test.ts` pins the returned lineage and the no-read internal path.

## Left as is

`useSidebarSessions.ts` still refetches the whole sidebar list on every `session_index.updated` / `read` / `read_scope` event (pre-existing, outside this lane). `useSessionGroup` (still used by `Index.tsx` and `ChatHeaderControls.tsx`) keeps its own 200 ms scheduler and the `:subagent:`/`:acp:` heuristic.

## Worktree note

`ui/` is an npm package (`package-lock.json`, no pnpm lockfile), so `pnpm install --frozen-lockfile` fails there with `ERR_PNPM_NO_LOCKFILE`. A lane worktree can share the main checkout's installed dependencies with a `node_modules` symlink for both `ui/` and `runtime/` (git-discipline's isolated-worktree recipe); vitest, tsgo and eslint all ran through it.
