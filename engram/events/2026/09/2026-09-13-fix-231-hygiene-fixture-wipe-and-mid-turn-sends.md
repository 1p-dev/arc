# The full-boot reload flake was the fixture wiping a state dir under an open store, and a mid-turn send does not join a turn that makes no tool call

Date: 2026-09-13. Lane fix-231-hygiene (branch `lane/fix-231-hygiene`), six small items from the 229 and 230 shakedowns and task #82 / #93.

## 1. `server.reload.test.ts` flake (task #93 part 2): the brief's premise was inverted

The brief said the fixture's `general` agent had no registered workspace, so its Memory Space was rootless and faulted on the Engram coordinator's clock. An instrumented local run (`PLAYER_ONE_TEST_MINIMAL_GATEWAY=0 vitest run --config vitest.gateway.config.ts src/gateway/server.reload.test.ts`, markers written from `core-provision.ts`, the coordinator's `notifyOperator` and the fixture's drain) showed the opposite: on the first boot `main-mem` is the one that is NOT provisioned (`core_memory_workspace_unresolved:main: no registered workspace and the config does not name one`), while `coordinator-mem` and `general-mem` are provisioned at `<tempHome>/.openclaw/workspaces/{coordinator,general}/memory`, inside the state dir.

The faults come on the SECOND boot, both spaces at once, `memory_space_root_missing`: "The registered root for Memory Space coordinator-mem is missing or is not a directory." (and the same for general-mem). Cause: `installGatewayTestHooks({ scope: "suite" })` keeps one state dir path and `rm -rf`s it before every test, but the orchestration store (`<stateDir>/jobs/orchestration.db`, which holds `memory_systems`) and 1p.db are process-wide singleton connections, and on Linux an open handle keeps answering from the unlinked file. So the second boot found both spaces already registered through the stale handle, skipped provisioning them (idempotency), and the coordinator's 5 s tick faulted them into `agent:main:main`'s system-event queue, where `drainSystemEvents` in the one-shot secret-warning cases picked it up between two drains. The drain marker showed exactly one `[ENGRAM_MEMORY_FAULT]` line, at the reset of the next test.

Fix: `resetGatewayTestState` calls `closeOrchestrationDb()` (which also closes 1p.db under vitest) before the wipe. Pinned by `runtime/src/gateway/test-helpers.state-reset.test.ts`: case 1 writes a scratch table through both stores and reads it back (the control), case 2 runs after the fixture reset and must find neither. Red with the fixture at origin/main, green with the fix. The same instrumented reload run after the fix produced no fault marker. Recorded in `dev-skills/testing-fixtures/SKILL.md` (Runtime seams and teardown).

Per-test scope (`scope: "test"`) never showed this: it makes a new temp home per test, the path changes, and `getOrchestrationDb` reopens on a path change. Suite scope is the one that reuses the path.

## 2. What the runtime does with a message sent during a running turn (230 abnormality 16)

The shakedown skill said a message sent mid-turn "joins that turn as a second user message rather than queueing behind it". The code (`auto-reply/reply/queue/settings.ts` `defaultQueueModeForChannel`, `get-reply-run.ts`, `agent-runner.ts`, `agents/steering.ts`): webchat and external direct chats default to queue mode `steer`; group and channel chats to `collect`. A steer is pushed onto the active pi run and pi drains steered messages after the current turn's tool calls finish, immediately before the next LLM call. A turn that makes no tool call has no such seam: the run ends with the steer undrained (`onLost("ended")`), and the runner requeues the message as a followup turn that runs next. That is exactly the 230 reading: an essay turn completed in full, then the marker turn ran 114 s later. Both paths are the runtime working; the skill texts (`shakedown` Step 5 paragraph, `shakedown-adversarial` N.1) now say so. No runtime change in this lane.

## 3. Three shakedown wording facts (229 A12, A14; 230 abnormality 15)

- There is no `coding` toolset (`tools_load` answers `unknownToolsets`); `TOOLS_CODING` exists as a policy group, which is a different thing. The toolset the coding lane loads is `coding-harness` (carries `oc_sessions_spawn`); `exec`, `process` and `cli_mirror` are core tools. Lane 8 of `shakedown` names it now.
- `channels.status` is an `operator.admin` RPC with no agent tool. `shakedown-memory` F.7 now points it at the operator proxy (or a driver on an admin connection).
- `ui-assistant-sitemap` carried two `/admin/devices` rows; merged into the `Admin > Devices` row, which keeps the `oc_nodes` clause.

## 4. `timer` cancel result carries `isError: false` (229 A1, open since 0.3.202)

`runtime/src/agents/tools/timer-tool.ts` cancel path: the payload the model reads is now `{ status: "canceled", isError: false, timerId, name }`, matching what the Spine lane pins. Set and list are unchanged.

## 5. `platform-tests/unit/models-tool.test.ts` read the dev box's config (task #82)

`refuseInstanceWideForNonMain` in `runtime/src/agents/tools/models.ts` calls `loadConfig()` to learn the default agent; unmocked, that is the box's config home, and a box whose default agent is not `main` refused `agent:main:test` in eight cases. The suite now mocks `loadConfig` (importOriginal spread, `{}` by default, mutable per case) and carries a control case where a config naming another default agent is refused `main_agent_only` before any routing call.
