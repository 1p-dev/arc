---
created: 2026-04-13
updated: 2026-04-13
---

# Startup plugin code has no gateway request scope

## The footgun

Player One's runtime APIs that talk to agent sessions -- `api.runtime.subagent.run`, anything that dispatches into a session or needs an agent context -- require a **gateway request scope**. That scope is set when the gateway is handling an incoming request (a gateway method call, a hook, a scheduled cron, a webhook). At those times the runtime knows "who is this for, what workspace, what caller".

**On plugin boot there is no request scope.** Any code running inside `register()` or a setup callback that tries to call `api.runtime.subagent.run` will fail with:

```
Plugin subagent dispatch requires a gateway request scope
(method: agent). No scope set and no fallback context available.
```

## How we hit it

Flowdown startup recovery swept `running` runs left over from a prior process and tried to re-dispatch them via the engine's `redispatchActiveStep` → `dispatcher.dispatch(ctx, run)` → `subagent.run(...)`. On restart:

1. Gateway boots, plugin `register()` runs.
2. `FlowEngine` initialises; `recoverRuns` fires.
3. For each orphaned `running` run, engine builds a fresh dispatch context, calls `subagent.run`.
4. `subagent.run` throws "requires a gateway request scope".
5. Caught in `performDispatch`, which calls `failRun` → run ends `status=failed, terminalReason="recovery dispatch failed: ..."`.

Visible in `flow_runs` table as failures immediately after every restart.

## The rule

**Do not call `api.runtime.subagent.run` (or any other scope-requiring runtime API) from boot-time plugin code.** If you need to drive agent sessions during startup, queue the work instead and let it fire on the first real request -- or, as here, decide the state is unrecoverable and mark it so.

Operations that are safe from startup:

- DB reads and writes (`flowRegistry`, `jobRegistry`, etc.) -- the DB is a plain file.
- In-memory setup (timers via `setTimeout`, Maps, caches).
- Hook registration via `api.on`.
- Gateway method registration.
- Reading files, cloning workspaces.

Operations that need a request scope:

- `api.runtime.subagent.run`
- Anything that creates or writes to an agent session
- Anything that produces operator-facing messages through the agent runtime

## How Flowdown recovery handles it

`flowdown/lib/recovery.ts` now reaps `status=running` runs as `orphaned_after_restart` on startup rather than re-dispatching them. The executor's in-memory session is gone after a restart anyway, so re-dispatch would be re-starting from whatever checkpoint the DB captured -- acceptable to the engine's contract but risky (executor may have done side-effects the engine didn't record). Reaping is the safer default and the operator can start a fresh run.

Other statuses are safe to resume from startup because they don't need `subagent.run`:

- `suspended` (timer): `timer.schedule(runId, expiresAt)` -- pure in-memory setTimeout.
- `suspended` (operator): no-op; the operator reply path reads from SQLite and works without a boot-time poke.
- `awaiting_child`: walk children, call `notifyParentOfChildCompletion` for terminal ones -- this eventually re-dispatches the parent, but only on the next real request cycle once the parent is unblocked.

## History

- 2026-04-13: discovered when orphaned email-assistant runs started failing with this exact message after every gateway restart. Recovery's re-dispatch path was the wrong tool; switched to reap-on-recovery. The underlying runtime API restriction is pre-existing Player One behaviour -- the note is here so anyone adding startup hooks knows.
