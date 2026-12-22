---
created: 2026-03-01
updated: 2026-09-30
---


# E2E Test Framework

The orchestration framework below records the original `tests/openclaw-test/`, `tests/smoke/` and `tests/agent/` surface. Current A2A durability scenarios additionally use the independent source-boot fixtures in `runtime/test/a2a/`; their full-boot requirements and evidence are separate from the historical orchestration coverage counts.

## A2A full-boot fixtures and restart evidence

`runtime/test/a2a/player-one-instance.ts` composes isolated roots, gateway processes and clients; `paired-conversation.ts` provides two provisioned full-boot peers with an open conversation. Each instance needs its own home/state roots, ports, identity and process because module-level stores prevent honest two-instance isolation in one Node process. Boot source through the fixture, not a worktree's potentially shared `dist` build. Minimal boot is suitable only when the assertion does not require durable session state: full boot removes inherited `VITEST` and both current/compatibility fast-test markers so `sessions.db` is real rather than in-memory. See the [fixture README](../../../runtime/test/a2a/README.md).

Health/listener readiness is not provisioned-agent or first-turn responsiveness. Wait for the provisioned agent, not the fallback `main` row; when testing management tools such as `a2a_connections`, drive the actual default agent rather than the provisioned general worker, whose tool group lacks them. Agent-tool loopback in the narrow two-instance test mode requires both the harness provider and shortened reply-watch deadline on the requesting instance. Preserve failing homes and child logs, including the CI timeline, instead of treating a setup timeout as evidence against protocol behaviour.

Teardown owns the process group and waits for actual exit and port release. `PLAYER_ONE_NO_RESPAWN=1` keeps the known pid authoritative; hot reload allows provisioning writes to reach the live config, whereas disabling reload prevents that. `child.killed` means a signal was sent, not that the child exited, and a signal-killed child can retain null `exitCode` forever: use the fixture's `hasExited`/`signalCode` handling. Close clients, handle proxy request/response errors, and retain only the fixture's own process targets.

The September 25/26 file-transfer journey established real SIGKILL recovery for either peer during a partially received large file, asserted the precondition on durable state and checked byte equality and receipts after restart. A recording proxy counted zero refetches of completed files and a resumed range for the incomplete file. This supersedes earlier abandoned restart cases, not every unrelated live-check gap. A dead receiver's WAL may require an ordinary database connection to recover before inspection; the component-level restart fixture also holds the first response at a checkpoint so a busy runner cannot finish it before the kill. Place instruments where the tested signature/pairing contract remains intact rather than weakening verification to accommodate a proxy.

Sources: [full-boot fixture history](../../events/2026/09/2026-09-20-a2a-07-harness-foundation.md) and an internal note. an internal note retains the unrecorded browser/live matrix; an internal note owns the current set protocol and resume invariants. These recorded checks do not claim a new live rerun during documentation reconciliation.

## Framework (`tests/openclaw-test/`)

Three core components:

- **GatewayTestClient** (`gateway-client.ts`): WebSocket client for gateway RPC calls. Must include `"tool-events"` in the `caps` array during connect handshake to receive tool stream events.
- **GatewaySSH** (`ssh-client.ts`): SSH client for server-side inspection -- DB queries, filesystem checks, gateway config, log reading.
- **TraceCollector** (`trace-collector.ts`): Subscribes to gateway agent events and builds structured trace trees. Handles both stream-based format (primary) and legacy event-based format.

## Gateway event format

Stream-based, not event-based:
- `{ stream: "lifecycle", data: { phase: "start"|"end" } }`
- `{ stream: "tool", data: { phase: "start"|"result", name: "tool_name" } }`
- `{ stream: "assistant", data: { text, delta } }`

Tool events are NOT broadcast by default -- only to connections with `"tool-events"` capability in the `caps` array.

## Agent event wrapping

Events arrive double-wrapped: `{ type: "event", event: "agent", payload: { sessionKey, event, ... } }`. Must unwrap `payload` to get the flat `AgentEvent` shape.

## Client authentication

- `client.id` must be exactly `"gateway-client"` -- any other value fails with `invalid connect params`.
- `agent` RPC requires `idempotencyKey: randomUUID()` in params.
- ~~Each test run generates a fresh Ed25519 keypair, triggering device pairing.~~ Solved with persistent device identity: `loadOrCreateDeviceIdentity()` saves to `.test-device.json` on first run, loads from disk on subsequent runs. Gateway recognises the already-paired device. Constructor accepts optional `deviceIdentity` parameter. Fallback: `setup.ts` SSH auto-approval if pairing is still needed.

## Gateway RPC response shapes

- `job.list` -- returns plain array (not `{ jobs: [...] }`)
- `job.get` -- returns `{ job, tasks, messages, runs }` (job nested under `.job`)
- `task_add` -- returns full Task object with `id` field (not `{ taskId }`)
- `run_create` -- returns `{ runId, ... }`

## Session key format

Tests must use `agent:main:${sessionKey}` for event collection. The gateway prepends `agent:<agentId>:` to all session keys.

## Test structure

**Smoke tests** (`tests/smoke/`) -- fast, deterministic:
- `framework-selftest.test.ts` -- SSH, WS RPC, LLM agent call verification
- `fixture-crud.test.ts` -- Job/run/task CRUD via direct tool invocation (no LLM)
- `job-lifecycle.test.ts` -- Job auto-completion when all runs/tasks are terminal
- `skills-sync.test.ts` -- Skills deployed and discoverable, tool deny verification
- `workspace-structure.test.ts` -- YYYY/MMM directory layout, named workspace IDs, slug from title

**LLM agent tests** (`tests/agent/`) -- conversational, non-deterministic:
- `coordinator-flow.test.ts` -- Conversational job creation, task delegation, DB verification
- `worker-flow.test.ts` -- Task execution and failure handling

## Status Vocabulary

Use the right enum family in assertions. Run statuses are `planned`, `active`, `done`, and `failed`. Task statuses are `pending`, `claimed`, `done`, `failed`, and planning and approval states where applicable. Avoid generic `completed`/`pending` wording when asserting run state.

## Design decisions

- Tests in `tests/`, NOT in `tests/openclaw-test/tests/` (framework is a separate package)
- LLM agent tests are fully conversational -- no `invokeTool()` for setup, talk to the agent like a user
- Vitest config at `tests/vitest.config.ts` with sequential execution (single fork, shared gateway)
- Transient 502 errors from gateway are infrastructure issues, not test bugs

## Workspace verification

`jobDirInWorkspace()` in `runtime/src/workspaces/files.ts` builds job directories at `<workspaces root>/default/jobs/YYYY/MMM/job-slug/`, where the root is whatever the canon resolves on that instance (`resolvePlayerOneWorkspacesDir`), never a literal path. Tests verify: (1) URI contains YYYY/MMM pattern, (2) named workspace ID linked in orchestration DB, (3) slug derived from job title.

## Coverage

58 tests across 8 files (54 smoke, 4 agent). 34 consistently passing as of 2026-03-02 (remainder are transient 502/pairing timeouts from parallel connections).

### Planning flow tests (added 2026-03-02)

`tests/smoke/planning-flow.test.ts` -- 20 tests covering:
- `requirePlanning` gate (blocks `job_run` until plan exists)
- `job_plan` tool (correct session key, prompt injection, coordinator key update)
- Operator message flow (`teammate_message` with `inputNeeded`, inbox visibility, mark-read)
- Direct job run (no planning required)
- Plan save/retrieve round-trip (`planUpdatedAt` not `updatedAt`)
- Run dependencies (`dependsOn`, planned status, dependency links)
- Full planning-then-execution sequence

**Discoveries:** `job_run` `planning_required` error arrives as successful tool response with error in JSON body (not HTTP error). `job_plan_get` returns `planUpdatedAt` field (not `updatedAt`).

## Device identity persistence (added 2026-03-02)

`loadOrCreateDeviceIdentity()` in `tests/openclaw-test/src/gateway-client.ts`:
- First run: generates Ed25519 keypair, saves to `.test-device.json` (gitignored)
- Subsequent runs: loads from disk; gateway recognises already-paired device
- `GatewayTestClient` constructor accepts optional `deviceIdentity` parameter
- Exported from `tests/openclaw-test/src/index.ts` for direct use
- 2026-06-20: Added run-status versus task-status assertion vocabulary.

## Evidence and suite-scope rules

Scripted probes establish mechanisms but can bias an agent toward an expected answer; natural scenarios use neutral names and are judged from durable files, transcripts, database rows, and other artifacts rather than chat prose. Restarted lanes without safe cleanup are skipped, and a shakedown finding becomes an issue only after its mechanism is verified.

Adding an export to a hand-mocked context requires a repository-wide mock-surface sweep. Prefer `importOriginal` with a spread when safe; otherwise run the complete consumer suite because typecheck and a feature-local test cannot discover omitted mock exports elsewhere.

The full UI command is `npx --prefix ui vitest run`. `vitest run src/test/` selects only that directory and omits colocated component, hook, client, and page tests while still printing a green summary.
