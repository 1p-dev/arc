---
created: 2026-04-12
updated: 2026-04-15
---

# Flowdown engine

**Status: Day 1 shipped (2026-04-13).** Orchestrator, state machine, registry, dispatch wiring, executor skill, tools, and gateway methods are all in main. 74 unit tests pass. Live-fire against a real LLM session has been done once successfully and the routing failure mode (flow outside `flows/`) is fixed.

Architecture locked 2026-04-12. See [engine architecture decision](../decisions/flowdown-engine-architecture-v1.md) for rationale and an internal plan for the original build plan.

## What it is

Execution engine for Flowdown flows. Owns control flow, retries, waits, sub-flows, error handlers, and the audit log. The LLM owns step prose. Every agent-side mutation flows through `flow_state` with a `runId + dispatchId` echo; stale dispatches are rejected.

## Where it lives

| Area    | File                                                                                                  | Role                                                                                                                                                                                                                                                                                                                                 |
| ------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Core    | [flowdown/lib/stateMachine.ts](../../../flowdown/lib/stateMachine.ts)                                 | Pure planner: `planInitialDispatch`, `planFlowStateCall`, `planTimerWake`, `planOperatorResponse`, `planChildCompletion`, `buildBranchMap`, `resolveNextAction`, `newDispatchId`. Returns `PlannedTransition { runAfter, events, followUp }`. No DB.                                                                                 |
| Core    | [flowdown/lib/engine.ts](../../../flowdown/lib/engine.ts)                                             | `FlowEngine` class with adapters (FlowRegistryAdapter / WorkspaceAdapter / DispatchAdapter / TimerAdapter). Entry points: `startRun`, `handleFlowState`, `respondToWait`, `handleTimerWake`, `cancelRun`, `notifyParentOfChildCompletion`. Captures followUp via closure so transactional apply + fire-follow-up read the same plan. |
| Core    | [flowdown/lib/dispatch.ts](../../../flowdown/lib/dispatch.ts)                                         | `buildDispatchContext` + `formatDispatchContext`. Extracts `__operatorResponse` from scratchpad and strips it from what the LLM sees.                                                                                                                                                                                                |
| Core    | [flowdown/lib/resolver.ts](../../../flowdown/lib/resolver.ts)                                         | V2 directory-only: flows are `flows/<name>/FLOW.md`. Precedence: (1) absolute path (file or dir), (2) workspace-relative verbatim, (3) `flows/<path>` fallback, (4) flat-name index that walks `flows/` for `FLOW.md` files. No more flat `.flow.md` support.                                                                        |
| Core    | [flowdown/lib/cycleDetect.ts](../../../flowdown/lib/cycleDetect.ts)                                   | Walks parent chain before spawning a child; catches runtime cycles the linter R4 can't see.                                                                                                                                                                                                                                          |
| Plugin  | [plugin/src/flowRegistry.ts](../../../plugin/src/flowRegistry.ts)                                     | SQLite-backed registry. `createRun`, `getRun`, `getRunBySession`, `listRuns`, `getActiveRuns`, `getChildRunIds`, `listEvents`, `getRunTree`, `appendEvent`, **`applyTransition`**. Per-run mutex via `withRunLock` + one `BEGIN IMMEDIATE` transaction per mutation.                                                                 |
| Plugin  | [plugin/src/flowEngineSingleton.ts](../../../plugin/src/flowEngineSingleton.ts)                       | Process-wide `FlowEngine` holder. `setFlowEngine` / `getFlowEngine`.                                                                                                                                                                                                                                                                 |
| Plugin  | [plugin/src/tools/flow-state.ts](../../../plugin/src/tools/flow-state.ts)                             | Agent tool. Builds the typed `FlowStateCall` union from params and calls `engine.handleFlowState`.                                                                                                                                                                                                                                   |
| Plugin  | [plugin/src/tools/flowdown-run.ts](../../../plugin/src/tools/flowdown-run.ts)                         | Agent tool. Resolves workspaceId from `ctx.workspaceDir` via `workspaceFindByLocalPath`, calls `engine.startRun`, polls `getRun` for up to 60 s, returns a summary.                                                                                                                                                                  |
| Plugin  | [plugin/src/flowSearch.ts](../../../plugin/src/flowSearch.ts)                                         | Stemmed flow search for `context_search`. Agent-local flows get a 1.5x boost over the default workspace's shared flows. 60 s TTL per-directory cache.                                                                                                                                                                                |
| Plugin  | [plugin/index.ts](../../../plugin/index.ts)                                                           | Constructs one `FlowEngine` at register() with adapters wired to `flowRegistry`, `workspaceGet`, `setTimeout`, and `api.runtime.subagent.run`. Registers tools + gateway methods.                                                                                                                                                    |
| Gateway | [runtime/src/player-one-db/orchestration-schema.ts](../../../runtime/src/player-one-db/orchestration-schema.ts) | `flow_runs` + `flow_events` tables in the orchestration store (`<stateDir>/jobs/orchestration.db`); the plugin reaches the connection through the `player-one/plugin-sdk/player-one-orchestration-db` seam. `setOrchestrationDbPathForTests(path)` test hook.                                                                                    |
| Skill   | [runtime/assets/skill-data/flowdown-executor/SKILL.md](../../../runtime/assets/skill-data/flowdown-executor/SKILL.md)         | Loaded into every executor session via `extraSystemPrompt` on `runtime.subagent.run`, NOT via the normal force-load path. Teaches the runId/dispatchId contract, keyword→`flow_state` mapping, and scratchpad convention.                                                                                                            |

## SQLite tables

Co-tenant on `~/.openclaw/jobs/orchestration.db`. Schema stamped `flowdown_schema_version = '1'`.

- **`flow_runs`** -- latest snapshot per run. `UNIQUE INDEX` on `sessionId` enforces one dedicated session per run. Full column list in [runtime/src/player-one-db/orchestration-schema.ts](../../../runtime/src/player-one-db/orchestration-schema.ts).
- **`flow_events`** -- append-only audit log, one row per transition or notable engine action. Attempt history is derived from events; there is NO `flow_step_attempts` table.

## Dispatch mechanism

`api.runtime.subagent.run({ sessionKey: run.sessionId, message: formatDispatchContext(ctx), extraSystemPrompt: flowdownExecutorSkillBody, deliver: true })`. The executor skill body is read lazily from `~/.openclaw/skills/flowdown-executor/SKILL.md` at first dispatch and cached in a module-level variable for the process lifetime.

### Trimmed dispatches (added 2026-04-13)

The executor session is reused across every dispatch of a run (`sessionKey: run.sessionId` is constant), so dispatches 2+ arrive into a session that already has the flow file, inputs, and prior results from earlier turns. Re-sending them all each time was pure token bloat and was also making long sentinel loops feel noisy.

The engine now picks one of three dispatch shapes per call, emitted by [dispatch.ts](../../../flowdown/lib/dispatch.ts):

| `meta.kind` | Header                                                                                                           | Carries                                                                                                  | When                                                                                                                                                                                  |
| ----------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `full`      | `=== FLOWDOWN DISPATCH ===` (plus optional ` (recovery — cold session)` or ` (periodic refresh — full context)`) | Flow file, inputs, previousResults, scratchpad, step body, branch map, operator response, latest failure | First dispatch of a run, periodic refresh (every 20 same-step re-dispatches or 20 KB of delivered prompt text, whichever hits first), or recovery re-dispatch after a gateway restart |
| `same-step` | `=== FLOWDOWN CONTINUATION ===  (re-dispatch #N, <reason>)`                                                      | Operator response, latest failure, scratchpad only                                                       | Engine is re-dispatching the same step (retry, timer wake, operator response resume)                                                                                                  |
| `new-step`  | `=== FLOWDOWN NEXT STEP ===  (from: "<prev>")`                                                                   | Step body, scratchpad, branch map, previousResults                                                       | Engine advanced to a different step                                                                                                                                                   |

Decision is made in `FlowEngine.computeDispatchMeta` based on a per-run in-memory `dispatchTracker` (runId → `{ lastStep, sameStepSeq, charsSinceRefresh }`). The tracker is empty on boot, populated after each successful dispatch, and deleted when the run reaches a terminal status.

Recovery always sends `full` with `fullReason: "recovery"`. The recovery entry (`redispatchActiveStep`) clears any stale tracker entry first so the dispatcher re-warms cleanly.

Refresh thresholds (`REFRESH_AFTER_DISPATCHES = 20`, `REFRESH_AFTER_CHARS = 20_000`) bound how far context can drift before the engine sends a full refresh. Either counter crossing the threshold triggers a refresh; both reset on `full` dispatches.

A per-process `__flowEngine` singleton is stashed on `globalThis` so the timer callback (which is a bare `setTimeout`) can resolve the engine on fire.

## Gateway methods

Registered in [plugin/index.ts](../../../plugin/index.ts) alongside the existing orchestration methods:

| Method                   | Purpose                                                                            |
| ------------------------ | ---------------------------------------------------------------------------------- |
| `flowdown.startRun`      | `{workspaceId, flowName, inputs, agentId, triggeredBy, mode}` -> `{runId, status}` |
| `flowdown.getRun`        | `{runId}` -> `{run}`                                                               |
| `flowdown.getRunEvents`  | `{runId, limit?}` -> `{events}`                                                    |
| `flowdown.getRunTree`    | `{runId}` -> `{runs, events}`                                                      |
| `flowdown.listRuns`      | `{workspaceId?, status?, limit?}` -> `{runs}`                                      |
| `flowdown.respondToWait` | `{runId, dispatchId, answer}` -> `{run}`                                           |
| `flowdown.cancelRun`     | `{runId, reason?}` -> `{cancelled: true}`                                          |

## Runs management UI (2026-04-15)

The UI has a dedicated Flowdown runs surface:

- `/manage/flows`: list page with Active/Completed/Failed/All filter, text
  search, row click into detail, and cancel action.
- `/manage/flows/:runId`: detail page with `FlowCanvas` on the left and a right
  rail for run metadata, step states, collapsible inputs/scratchpad, and
  reverse-chronological events.
- Sidebar entry shows a live badge from `useActiveFlowRunCount()`.

Live updates reuse the orchestration event stream. The list refetches on
`flow.run.updated` and `flow.run.cancelled`; the detail page filters events by
`runId`.

Gotchas from the build:

- `flowdown.listRuns` status filters can be arrays. SQLite query construction
  must expand arrays to `status IN (?, ?, ?)`; binding the array as one arg
  makes better-sqlite3 treat it as named params and fail.
- `FlowRun.flowPath` is absolute. UI file loaders expect workspace-relative
  paths, so strip the workspace prefix before calling `useFlowdownFile`.
- Plugin changes require a gateway restart; `npm run build` only updates the
  bundle on disk.

## Agent-facing routing

`agent-core` SKILL.md has a work-type decision tree (top of `## Act`) that routes _"run X.flow.md"_-style asks directly to `flowdown_run` **before** reading `job-triage`. This is the fix for the original failure mode where agents read the flow file and walked the steps in their heads instead of handing it to the engine.

`context_search` indexes flows via [plugin/src/flowSearch.ts](../../../plugin/src/flowSearch.ts) so an ask like _"urgent routing"_ surfaces the matching `.flow.md` alongside skills/FTS5/Fold hits. Agent-local flows (the calling agent's workspace `flows/`) get a 1.5x score boost over the default workspace's shared flows. Results tagged `[agent]` or `[global]` in the path display.

## Gotchas learned the hard way

- **Executor force-load isn't via the normal force-load mechanism.** `agent-core` force-loads via `COMMON_FORCE` in `prompt-config.ts`. The executor skill does NOT -- it's injected per-dispatch via `extraSystemPrompt` on the subagent run call, because only the spawned executor session needs it.
- **`flowdown_run` must use the current workspace.** The tool factory receives `ctx.workspaceDir` and resolves it to a workspaceId via `workspaceFindByLocalPath`. Do not hard-code the default workspace.
- **Stale dispatch rejection is contract-level.** Every `flow_state` echoes `{runId, dispatchId}`. The engine rejects with `{acknowledged: false, stale: true, reason}` if the dispatchId doesn't match the run's `activeDispatchId`. Covered by the "rejects a stale dispatchId after retry moves on" test.
- **`planChildCompletion` used to respawn the child.** After injecting `runFlowResult` into the parent's step state, it called `resolveNextAction` which saw the still-present `runFlowInputs` marker and tried to spawn again. Fix: strip `runFlowInputs` before advancing. Fixed 2026-04-13 in `planChildCompletion`.
- **LLMs stringify structured values passed through `result` and `scratchpad`.** `typeof === "object"` checks miss string-wrapped JSON, and spreading a string produces `{ "0": "{", "1": "\"", ... }` char-indexed garbage. Hit us three times: scratchpad on operator-reply, sub-flow spawn detection, sub-flow return injection. Fix: coerce via `asObjectResult` / `coerceScratchpadToObject` before any shape check or spread. See `engram/concepts/problems/llm-stringifies-structured-values.md`.
- **The engine's `fireFollowUp` must read the plan committed inside the transaction.** Early version re-derived it from pre-transaction state, which is stale under concurrency. Fix: capture `followUp` via closure in the `applyTransition` callback. See `handleFlowState` in `engine.ts`.
- **`plugin/package.json` needs `"type": "module"`.** Tests import plugin modules directly via NodeNext resolution, which requires ESM because several use `import.meta.url`. Plugin always was ESM via esbuild; the package.json declaration just aligns static analysis.
- **Flow resolver now accepts absolute + verbatim workspace-relative paths.** v1 was `flows/`-only, which made running examples at an internal plan impossible without a copy. Fixed 2026-04-13.

## Tests

74 unit tests in [tests/unit/](../../../tests/unit/) covering:

- `flowdown-state-machine.test.ts` (30) -- pure planner
- `flowdown-resolver.test.ts` (12) -- precedence incl. absolute, verbatim, and escape defence
- `flowdown-registry.test.ts` (9) -- real SQLite via `setDbPathForTests`, per-run mutex serialisation, rollback
- `flowdown-engine.test.ts` (6) -- full `FlowEngine` with `FakeDispatcher`/`FakeTimer`: happy path, RETRY + stale rejection, operator wait + respond, sub-flow spawn + return, cancel cascade
- `flowdown-search.test.ts` (17) -- discovery, ranking, agent-local vs global boost, cache invalidation

Run: `cd tests && npm run test:unit` (~9 s).

## Not yet built

- **Recovery after a restart.** Shipped as `flowdown/runtime/run-rehydration.ts`, scheduled after the boot window. A non-terminal run is classified from what is on disk: an open `flow_run_waits` row, an open `pending_asks` row or a live child means the continuation survived, so the run is rehydrated to `suspended` and the DB-derived dispatcher and sweep drive it; an open ask with no wait listening gets its correlation wait re-registered. A run with nothing outstanding is settled `failed` (`orphaned_on_boot`) with a `run_interrupted` marker naming the interruption (`wake_consumed` when the dispatcher had taken the wake and the process died before delivering it, `mid_step` otherwise) and whether it was recoverable in principle.
- **Filesystem watcher for flow changes.** The flow-search cache has a 60 s TTL; there's no invalidation on disk changes. Fine for now; add if sprawling flows become a problem.
- **Meilisearch doc type for flows.** Skipped for v1 -- the in-memory stemmed index is fast enough for tens-to-hundreds of flows per workspace.

## Authoring principles (encoded in the flowdown skill)

Two key principles the flowdown authoring skill now teaches, driven by real failures:

1. **Steps say what, not how.** Step prose describes outcomes ("check all inboxes for unread emails"). Implementation goes in `> Hint:` / `> **Notes:**` advisory lines. Inline shell commands make flows brittle. (Design principle 5 in FLOW-SPEC.md.)

2. **Steps are phase boundaries, not loop bodies.** Each transition costs a full LLM dispatch. A backward GOTO loop across 5 steps costs 5x per item; batch iteration inside one step costs one dispatch. The email-assistant flow demonstrated this: 75 dispatches for 15 emails vs 3 dispatches with a collapsed "process all" step.

## Execution modes (two tools, one engine)

The system now has two execution tools. The LLM decides which to use based on flow complexity:

1. **`flow_step` (inline, pull model)** — agent stays in its session, calls `flow_step({action:"start"})` then `flow_step({action:"complete"})` per step. Engine resolves branching, returns step briefings with body/hints/notes/onError/scope guidance. No SQLite, no audit trail, session-scoped in-memory state. Right for short linear flows the operator is watching. Escalates to `flowdown_run` if it hits WAIT/ASK OPERATOR/RUN FLOW.

2. **`flowdown_run` (engine, push model)** — spawns a dedicated executor session per step via `runtime.subagent.run`. Full SQLite audit trail, timer-based retries, operator wait cards, sub-flow management. Right for long-running, auditable, or suspension-capable flows.

The `work-router` skill (force-loaded via `agent-core`) routes work to the right tier (answer / inline / job / flow), and the `flowdown` skill teaches inline vs engine mode selection.

## Trigger subsystem (added 2026-04-15)

Flows now actually fire automatically. The `## Trigger` section accepts
a fenced `json` code block with declarations; the runtime parses it at
flow-load time and subscribes each declaration to the right primitive.
Plan + full design in an internal plan.

### Primitives shipped

| Kind     | Source file                                                                                                                                                       | Fires on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cron`   | [flowdown/lib/triggers/cronScheduler.ts](../../../flowdown/lib/triggers/cronScheduler.ts)                                                                         | A 5-field cron expression matching wall-clock time. Supports ranges, lists, steps, `MON-FRI`/`JAN-DEC` aliases. No quartz extensions.                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `poller` | [flowdown/lib/triggers/pollScheduler.ts](../../../flowdown/lib/triggers/pollScheduler.ts)                                                                         | Probe output's state-hash changes between ticks. Stock probe kind is `http` (GET/POST with headers). Intervals clamp to a 10s floor. First tick seeds the baseline without firing so restarts don't flood.                                                                                                                                                                                                                                                                                                                                                                                        |
| `event`  | [flowdown/lib/triggers/eventDispatcher.ts](../../../flowdown/lib/triggers/eventDispatcher.ts) + [eventMatcher.ts](../../../flowdown/lib/triggers/eventMatcher.ts) | A normalised channel message (`source: "channel"`, v1) matches a declaration's `filter` (channel / messageType / chatId / from / text-glob / textRegex). Pass-through by design: the matched message still routes to its agent session. Multiple subs can fire on the same message. Wired into the plugin's `message_received` hook at priority 150 (after operator-channel claim at 100); also exposed via `flowdown.dispatch_channel_event` gateway RPC for test-fire / dry-run. Plan: an internal plan. |
| webhook  | deferred                                                                                                                                                          | Player One plugin HTTP routes require auth; no clean unauthenticated reception. See an internal note.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

### Supporting bits

- [flowdown/lib/triggers/registry.ts](../../../flowdown/lib/triggers/registry.ts) -- in-memory `TriggerSubscription` store. Flow file is authoritative; the registry is a materialised view rebuilt from disk at bootstrap. Subscriptions have state `draft | active | disabled`; only `active` fires through the registered callback.
- [flowdown/lib/triggers/jsonPath.ts](../../../flowdown/lib/triggers/jsonPath.ts) -- minimal JSONPath evaluator for `stateHash.expression` and `inputMapping.*`. Supports `$`, `.key`, `[index]`, `[*]`. No filter predicates or recursive descent. Plus `hashStateValue` for change detection (FNV-1a over canonical JSON).
- [plugin/src/triggerBoot.ts](../../../plugin/src/triggerBoot.ts) -- walks every workspace's `flows/<name>/FLOW.md` at engine-init, registers each declared trigger, fires callback wired to `engine.startRun`. Respects `"state": "draft"` on declarations so authors can stage a trigger before going live.

### Gateway methods

- `flowdown.triggers.list` -- every subscription + its rollup (fireCount, lastFiredAt, lastRunId, nextFireAt for cron).
- `flowdown.triggers.setState` -- flip a subscription to active/draft/disabled.
- `flowdown.triggers.killAll` -- disable every subscription system-wide (kill switch). Flows untouched.
- `flowdown.triggers.testFire` -- force-fire a subscription regardless of state for debugging.

### Lint rules

- **T1** (pass 1, warning) -- malformed structured `## Trigger` block (unclosed fence, invalid JSON, missing `type`).
- **T5** (pass 1, error) -- event trigger has both `filter.text` and `filter.textRegex`. Pick one.
- **T6** (pass 1, error) -- event trigger's `source` is not `"channel"`. v1 only supports channel events.
- **T7** (pass 1, error) -- event trigger has no `filter` field. Require `{}` to assert match-all intentionally.

### Author-facing skills

- `flowdown` -- structured trigger syntax in the `## Trigger` section example.
- `trigger-setup` -- operator-facing: environment wiring, cron/poller recipes, state-hash idioms, credential scoping, approval flow.
- `provider-builder` -- AI-facing: how to author a custom provider when stock primitives don't cover a source. Eleven security rules baked in.
- `trigger-debugging` -- six-step diagnosis checklist for "trigger isn't firing as expected".

### Not yet built

- **Webhook primitive.** Blocked on unauthenticated plugin HTTP route support in Player One. See the problem note below.
- **Event `consume: true`.** The declaration field is accepted but not wired. Pass-through only in v1: the matched message still routes to its agent session. Implementing claim requires hooking `inbound_claim` (which can return `{ handled: true }`) rather than `message_received` (which cannot), and defining a contract for how `consume` interacts with the operator-channel claim path.
- **Shared trigger-providers directory.** `trigger-providers/<name>/PROVIDER.md` + probe scripts. Skills describe the layout; the runner isn't wired yet.
- **Triggers UI page.** Another agent started one (`ui/src/pages/FlowRuns.tsx`); will show `flowdown.triggers.list` output with enable/disable, test-fire, and the kill switch.
- **Rate limits + spam circuit-breaker.** Designed in the plan (500 fires/10min auto-reverts provider to draft); not yet enforced in code.

## Related gotchas

- **Player One has two hook buckets.** `api.on` is the one that actually fires; `api.registerHook` populates a metadata-only registry. See `engram/concepts/problems/hook-buckets.md`. Operator-channel return routing was broken for half a day because the `inbound_claim` hook was in the wrong bucket.
- **No gateway request scope at startup.** `api.runtime.subagent.run` cannot be called from boot-time code. See `engram/concepts/problems/startup-has-no-request-scope.md`. This is why boot rehydration never RE-DISPATCHES: it restores a run to `suspended` and lets the dispatcher and sweep drive it from a normal request scope later. It is also why a wake the dispatcher had already consumed is marked `resumable: true` and left rather than re-delivered at boot.
- **Plugin HTTP routes require auth.** Player One's `api.registerHttpRoute` only offers `auth: "plugin"` or `auth: "gateway"`. No `"public"` option, so we can't mount unauthenticated webhook receivers. See an internal note. Blocks the flowdown webhook primitive until resolved.

## History

- 2026-04-12: concept created; architecture locked
- 2026-04-13: Day 1 built and wired; unit suite (74 tests); flow-search integrated into `context_search`; `agent-core` decision tree; resolver accepts absolute + verbatim paths; idempotencyKey fix (executor sessions now spawn); error propagation fix (dispatch failures fail the run visibly); "what not how" + "step cost" authoring guidance added; first deploy to dev-host; `flow_step` inline tool wired and deployed; work-router plan Phase 1 complete; operator-channel return-path adapters v1 shipped (per-channel contract, Telegram + in-app, bind-on-outbound, 5-rule inbound matcher, ack-on-match); hook-bucket gotcha documented
- 2026-04-15: Runs management UI added at `/manage/flows` and
  `/manage/flows/:runId`; `listRuns` array status query bug fixed.
