---
created: 2026-10-18
updated: 2026-10-19
---
# Gateway maintenance scheduler and the Background Tasks page

The gateway runs its recurring housekeeping (media cleanup, the passthrough reaper, channel health, catalogue refresh, the orchestrator jobs, auth health, backup TTL cleaning and others) as jobs on one maintenance scheduler, `runtime/src/gateway/maintenance-scheduler.ts` (#13). It runs one job at a time through a single queue, so jobs no longer own a `setInterval` each and no two coincide. Operators see and control the jobs on Admin > Installation > Background Tasks (`/admin/background-tasks`, issue #69). The contract is `runtime/src/gateway/maintenance-tasks.ts`, the gateway methods are `maintenance.tasks.*` (`gateway/server-methods/maintenance-tasks.ts`), and `server.impl.ts` puts the gateway scheduler's `tasks` on `GatewayRequestContext.maintenanceTasks`. The node host's scheduler (`node-host/runner.ts`) is not wired to those methods.

## What a job declares

`MaintenanceJob` has a required `label` (short operator name, sentence case) and `description` (one plain sentence), and `pausable` (default true). A job without the first two fails the type-check, and `platform-tests/` is outside the runtime `tsconfig`, so when a `MaintenanceJob` field becomes required also search `platform-tests/` and run `npm --prefix platform-tests run typecheck`. Every boot job in `server-maintenance.ts` and every `registerMaintenanceJob` call carries them.

- `gateway-health-refresh` ("Channel health check") is `pausable: false`: the channel probes run inside it and every client's connect and broadcast health is the snapshot it keeps. It probes channel accounts and summarises agents and sessions and checks no model provider (provider sign-ins are the separate, pausable "Sign-in token check"), so the label says channel, not provider.
- `channel-health-monitor` ("Channel restart check") stays pausable: it only restarts stale or stopped accounts, and config can already turn it off.
- A failure is a throw. A job that catches, logs and returns shows OK on the page. Six jobs used to hide failures this way; they now throw and log the same line from `onError` (`runDbMaintenance` throws instead of logging `db-maintenance-error`, `model-catalogue-refresh` turns a `failed` or `refused` outcome into a throw).
- A job that throttles itself (`db-maintenance` skips inside its hour, the chat-index orphan sweep keeps a minute between passes) takes `MaintenanceRunContext { requested }` so Run now can force a real pass; otherwise Run now shows a fresh OK run that did nothing.

## Scheduler semantics

- Each job reports two windows: `window` (since the last `evt=maintenance_summary` line, which empties it) and `sinceStart` (never reset). The summary only rolls when a run finishes, so with every job paused "this hour" can run longer than an hour; the summary line itself is unchanged. `lastRun` is the last finished run (`startedAt`, `durationMs`, `result`); the run in flight is `runningSince`.
- `lastFailure` is the wall time plus the message, redacted with the logs' own redaction forced on (`redactSensitiveText(..., { mode: "tools" })`, the first 32 KB redacted before the cut, so a PEM block cannot be split with its key body unmasked) and then clipped to 500 characters as it is stored, so every surface carries the same text.
- Pause is in memory only, a `Map<name, pausedAt>` by job name, so a job re-registered on the same scheduler stays paused and a new scheduler starts empty. A paused job is skipped; its due time stands still, so resume makes one catch-up run. A job declared `pausable: false` clears any pause under its name.
- Run now: the earliest asked Run now goes before any due job, fires from a fresh `setTimeout(0)` (never in the tick it was asked for), and never starts while another run holds the queue. Straight after a Run now the earliest due job goes first, so two jobs taking turns at Run now cannot starve everything else, the unpausable health check included. It is refused `already_running` while any run of that name is in flight (an overrunning one too) and `already_queued` when one is queued. On a paused job it runs once and the job stays paused; pausing drops a queued Run now. Refusal order: `unknown_task`, `scheduler_stopped`, then the control's own. Run now is not counted against the control-plane write budget (`CONTROL_PLANE_WRITE_METHODS`), since the fairness rule removes the abuse the budget would target.
- A run past its ceiling (default 30 s) releases the queue and keeps running, so another job, or a Run now, may start beside it.
- A job must not overlap itself across an in-process restart. `stop()` waits 5 s and lets shutdown go on, but the abandoned run keeps going; the stopping scheduler puts runs still in flight into `carriedRuns` on the process-wide registration state and the next scheduler adopts them by name until each settles. A carried run holds no queue slot, and its row shows `running` or `running-long`.
- The control log line carries the actor (`formatControlPlaneActor(resolveControlPlaneActor(client))`: actor, device, ip, conn), as `config.patch` and `update.run` do.

## The page

- Rows are separate grids, and separate grids share columns only when every track has a fixed width (the controls track is a fixed `12rem`; an `auto` track put the columns 150 to 190 px left of their headings and moved them between rows). The page keys its columns on a size container (`bg-tasks`, arbitrary `[@container_bg-tasks_(min-width:52rem)]:` variants written out whole, because Tailwind 3.4 here has no container-queries plugin and builds only classes it finds written out), not the viewport.
- The scheduler row says "4 tasks: 1 running long, 1 paused" and not a running count that includes the long run twice. It names each window with its real span from `windowMs` ("This hour (the last 32m)", "Since start (2h ago)"), and shares read "of that time".
- Run now's accessible name is `Run now: <label>` (label in name). Controls use `aria-disabled` with an early return while an answer is pending, not `disabled`, so focus stays on Pause as it turns into Resume. Phone taps get an invisible layer to 44 px on a coarse pointer, as `ShellSearchField` does.
- Tests: `runtime/src/gateway/maintenance-scheduler.test.ts` ("the operator's controls"), `server-maintenance.test.ts` (the real scheduler through the real handlers; a booted minimal test gateway runs no maintenance and would only answer "not available"), `ui/src/test/admin-background-tasks.test.tsx`. On fake timers a `setTimeout(0)` armed from inside another timer callback can fire 1 ms later, so assert `>=` on such start times.

## Related

- an internal note: the reaper is a job here, every ten minutes.
- [orphan sweep and workspace rebuild](../problems/orphan-sweep-and-workspace-rebuild.md): why the scheduler replaced coprime `setInterval` periods.
- [gateway readiness and event-loop safety](../workflows/gateway-readiness-and-event-loop-safety.md).

## Dated record

- an internal note
