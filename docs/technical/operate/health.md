# Health and troubleshooting

This page is the machine-side companion to [When something goes wrong](https://docs.1p.dev/guides/troubleshooting/), which covers the same ground from inside the app.

The runtime answers four HTTP probes and one RPC, and they answer different questions. Most faults are settled by asking the right one first, before touching anything. Inside the app the main assistant does the same work through the `heal` skill family; this page is for whoever has shell access to the machine.

## The endpoints

All four are served by the runtime process on its own port, 18789 by default. `/health` is claimed by the Player One HTTP handler before the runtime config is loaded, so it still answers when config loading is the thing that failed. The other three are served by the probe stage at the end of the request chain.

| Path | What it checks | What a non-200 means |
|---|---|---|
| `/health` | Warm-up: has the model catalogue loaded, have the boot's own steps closed (waited for up to 60 s), and has the runtime published its readiness state | 503 with `status: "starting"` while warm-up runs, or 503 with `status: "unhealthy"` and an `error` string after warm-up failed |
| `/healthz` | Nothing but the process: is it alive and answering HTTP | Never returns a body-level failure. A non-answer means the process is dead or not listening |
| `/ready` | Channel readiness, from the channel health monitor | 503, with a `failing` array naming each channel that is down |
| `/readyz` | The same check as `/ready` | The same as `/ready` |

`/health` returns `{"ready":true,"status":"healthy","gateway":"ready","warmup":"ready","elapsedMs":…,"timestamp":…,"version":…,"commit":…}` once warm-up succeeds. Warm-up is terminal once it reaches ready or failed, so the answer is served from memory after that and a steady-state probe never touches the disk. The state itself is mirrored to `/tmp/gateway-ready.json`, which is a diagnostic detail rather than the contract: read the endpoint, not the file.

`/healthz` returns `{"ok":true,"status":"live"}` and inspects nothing at all. That is the point of it.

`/ready` returns the full result (`ready`, `failing`, `uptimeMs`) only to a request that arrives directly from the loopback address or carries a valid bearer token. Anything else gets `{"ready":…}` and no detail. The check ignores four cases deliberately, because none of them should remove a healthy runtime from service: an unmanaged channel, a stale socket, a channel already in a terminal state, and a channel that is not running but has a restart pending. The result is cached for one second.

The three probe-stage routes accept `GET` and `HEAD` only and answer anything else with 405 and an `Allow` header; `/health` accepts `GET`, answers `OPTIONS` with a 204 preflight, and rejects `HEAD` with 405. The route table is in `runtime/src/gateway/server-http.ts`; the warm-up handler is in `runtime/src/gateway/player-one-auth-http.ts`.

Over the WebSocket protocol there are three more. `health.ready` kicks warm-up if it is still idle and reports `ready`, `status`, `error`, `elapsedMs`, `uptime` and `memoryMB`. `health` returns the full channel and session snapshot, served from a cache up to five minutes old unless you pass `probe: true` to force a live probe. The channel health check refreshes that cache, with probes, every five minutes, so its channel results are from the last check. `status` returns the summary, with sensitive detail only for a caller holding `operator.admin`.

### Wiring the probes

If you are wiring a container platform, the three probes ask three different questions and must not share one endpoint.

- **Startup and readiness** point at `/health`. Both are reversible, so they may reflect warm-up state. Give startup a generous failure threshold: a cold start compiles the model catalogue.
- **Liveness** points at `/healthz`, and only there. Liveness is the one probe whose consequence is a restart, and a restart fixes neither a degraded dependency nor a failed warm-up. Pointing liveness at a composite endpoint turns a slow dependency into a kill switch.

The shipped image already carries a health check on `/health` with a 120 second start period, three retries and a 30 second interval. `docker inspect --format='{{.State.Health.Status}}' <container>` reads the result: `starting`, `healthy` or `unhealthy`. In Compose, a dependent service waits with `condition: service_healthy`.

Two optional compatibility listeners exist for deployments that have not yet moved off their old ports, set by `PLAYER_ONE_COMPAT_PUBLIC_PORT` and `PLAYER_ONE_COMPAT_INTERNAL_PORT` (with `PLAYER_ONE_COMPAT_PUBLIC_HOST` defaulting to `0.0.0.0` and `PLAYER_ONE_COMPAT_INTERNAL_HOST` to `127.0.0.1`). They are extra listeners in the same process, not separate processes, and they serve only the Player One auth and health routes plus plugin `/internal/` routes. They never carry the WebSocket endpoint or the Control UI. The internal port must differ from the runtime port. New configuration should target 18789 directly.

## First checks

Work down this list. Each step tells you whether to stop or continue, and most faults are named by step 3.

1. **Is the process alive?** `curl -fsS http://127.0.0.1:18789/healthz`. No answer means the process is not running or not listening, which is a service-manager question, not a runtime one. Check the unit or the container's restart history before anything else.
2. **Has it finished warm-up?** `curl -sS http://127.0.0.1:18789/health` and read `status`. `starting` on a machine that has been up for minutes means warm-up is wedged; `unhealthy` carries the reason in `error`. Either way the `[warm-up]` lines in the log say what it was loading and how long it took, and `[warm-up] readiness held` names the boot steps readiness waited for. [Reading a boot](#reading-a-boot) below says where the rest of the time went.
3. **Is it ready for channel traffic?** `curl -sS http://127.0.0.1:18789/ready` from the machine itself, so you get the `failing` array. A named channel is a channel fault, not a runtime fault: go to Admin > Communications (`/admin/connections`) and use that connection's **Test** and **Repair**.
4. **Can a client connect?** `1p health` fetches the snapshot from the running runtime over the protocol, and `1p status --all` prints a read-only diagnosis you can paste into a report. If the endpoints answer but these do not, the fault is in the protocol path or its auth, not in the process. If the web UI is the thing that cannot connect, rule out the browser first: hard refresh, then a private window, then another device. A fault that follows the device is on the device.
5. **Are the provider accounts healthy?** Chat failures classify themselves, and the class decides the fix. A rate limit or an exhausted quota is the provider answering, not a fault here: wait or move to a model on another provider. An expired sign-in needs a person on Admin > Accounts & Pools (`/admin/accounts`), where **Test** forces one real check. If every model on one provider fails at once, check that provider's status page before changing anything.
6. **Is the machine under pressure?** Admin > Resources (`/admin/resources`) shows memory against the limit, CPU, and a per-disk storage breakdown, with a pressure pill reading ok, elevated, high or critical. The same reading is available to the assistant as `oc_resource_status`, and over the protocol as `system.resources.status`.
7. **Is something queued up?** When the UI is slow but the machine is not under pressure, read the queues. `system.queues.status` (read scope) returns, for each central queue (command lanes by kind, session input and its interrupt workers, turn slots, team-chat threads, the harness actor queue and cron), its depth, the wait from enqueue to start and the run time over the current and the last minute; for each websocket method the time in the handler and the time to the socket; for each broadcast event its recipients and cost; the busy lanes with who holds them and who waits; and the last event-loop blocks with what they named. Its `turns` block is the turn limit ([Resources](../subsystems/resources.md)): `mode`, `limit`, the reserved slots, the turns `executing` and `waiting` by class, `full` (executing over the limit, as a ratio, or null with no limit) and the keys of any holds; a limit that stays full while turns wait is the limit, not the machine. The Queues card on Admin > Installation > Resources shows the same. The log carries the same each minute as `[queues] lvl=info evt=queue-window`, `evt=ws-method-window`, `evt=ws-fanout-window` and `evt=ws-connections-window` lines, and every `[event-loop] blocked` line names the deepest queue. The counters are always on and cost a few arithmetic operations per item (`runtime/src/infra/queue-metrics.ts`, `runtime/src/infra/ws-metrics.ts`).
8. **Are the services it depends on reachable?** Fold answers `/health` on port 3030 and the vector store sits behind it; the search indexer reads the runtime's own `/health` before its first reconcile, so a runtime that never goes healthy stalls indexing without any indexer fault. [Search deployment](search.md) covers the stack.
9. **Read the log for the window.** See [Logs](#logs) below. Do it while the fault is fresh: the rolling files are pruned after roughly a day, and replacing a container loses them.

`1p doctor` is disabled and will tell you so. Its checks and repairs assumed a single-tenant self-hosted machine and rewrote config, service units and state layout on that assumption, which damages an installation rather than repairing it. The one thing it still does is read-only: it lists files sitting where the layout says nothing should be.

## Repair paths

| Repair | Where | What it costs | Expected result |
|---|---|---|---|
| Flush caches | **Flush Caches** on Admin > Runtime (`/admin/gateway`) | Nothing. No restart | The model, sign-in, catalogue and pricing caches are cleared and re-read on the next request. Stale or phantom models disappear |
| Restart the runtime | **Restart Runtime** on the same page | In-flight replies and running flow runs, as described below | The page drops for a few seconds and returns, with config reloaded |
| Reconnect a provider | Admin > Accounts & Pools (`/admin/accounts`) | Nothing, but only a person can do it | The signed-out tag clears and the usage bars return. No cache flush or agent can revive a dead sign-in |
| Clean storage | The Storage section of Admin > Resources (`/admin/resources`) | Only what you approve | Caches, expired backups and old logs go; the pressure pill falls back |
| Rebuild the chat index | Admin > Chat Index (`/admin/search` and `/admin/search/index`), behind the Advanced toggle | Minutes of background work | The sidebar cache or the full-text index is rebuilt. Chat titles are not touched |
| Repair the vault key ring | The shell | Nothing | The permission errors stop |

**What a restart actually costs.** The process dies with whatever it was holding, and three subsystems recover differently.

- **Chats.** Every run in flight is recorded in `active-runs.json` with the `instanceId` of the process that started it. At boot the runtime scans that file and queues a continuation for each interrupted run. A leftover entry from an older `instanceId` also writes a restart notice into that conversation the next time it is used, so the person sees why their reply stopped. The transcript itself is never at risk.
- **Flows.** Artifact processes do not survive a restart. A boot reconciler takes every run still marked `running` and either marks it `suspended`, if it has open waits, so the dispatcher resumes it on the next match, or marks it `failed` with the reason `orphaned_on_boot` if it has none. Runs already `suspended` or `awaiting_child` are left alone and resume normally, because their state is derived from the database.
- **Jobs.** A startup recovery scan resets in-flight tasks and hands them back to the coordinator. A job stopped on purpose comes back with `job_resume`, with its runs, tasks, workers and workspace intact.

**A restart does not reclaim memory.** It restarts in place and keeps the same process and the same allocated memory. Only stopping and starting the whole installation replaces the process. Repeated restarts into the same workload are what arm the safe-mode breaker, which holds background starts, job resumes and scheduled runs on purpose; an administrator clears it from the red band at the top of the web UI.

**Two different memory faults look identical from outside.** An exit code of 137, or `OOMKilled`, is the container limit, which usually means off-heap growth such as a browser or native buffers, and raising the container or finding that consumer is the lever. An ordinary exit 1 with `FATAL ERROR: ... JavaScript heap out of memory` in the log is the process hitting the runtime's own heap ceiling while the container still has room, so raising the container changes nothing. The customer sees the same symptom and the fix is the opposite.

**Vault key ring permissions.** If the key file is group or world readable, is owned by a different user than the runtime, or its directory is group or world writable, the runtime logs one error per problem naming the observed mode and the exact remedy, and then loads the key anyway so the installation keeps serving. The remedies are `chmod 600` on the file, `chown` to the runtime's user, and `chmod 700` on the directory; if `ls -l` shows a trailing `+`, an ACL is granting the extra access and `setfacl -b` clears it. Integrity problems are different and stay fatal: a symlink, extra hard links, a bad format or a bad size all refuse the key.

Config is the one repair to treat as dangerous. A bad value can leave the runtime unable to start, and the web UI cannot fix it because the UI needs the runtime. Recovery then needs shell access to edit the file by hand. [Configuration](../runtime/configuration.md) covers `1p.json` and what validates.

`1p reset` and `1p uninstall` both remove data. Both take `--dry-run`, and both should be run that way first.

## Logs

The runtime writes one rolling file per day, `player-one-YYYY-MM-DD.log`, into a temporary directory that defaults to `/tmp/player-one`. Files older than 24 hours are pruned. When a file reaches `maxFileBytes` (500 MB by default), it moves to a `.1` part beside it (`player-one-YYYY-MM-DD.1.log`, replacing any older part, whose lines are lost) and writing starts again in a fresh file, which opens with a warning line naming the part. So each file and its part take at most twice `maxFileBytes`, and the newest lines are always kept. A System Logs view that is open when the file moves carries on across the move without a gap, and `logs_query` reads the part as well. The `logging` block in `1p.json` sets `level`, `file`, `maxFileBytes`, `consoleLevel`, `consoleStyle` and the redaction rules; `PLAYER_ONE_LOG_LEVEL` overrides the level from the environment.

Three surfaces read that stream, and they read the same records:

- **Admin > System Logs** (`/admin/logs`), behind the Advanced toggle, tails it live with filters and time ranges. This is the surface to send an operator to.
- **The `logs_query` tool**, which the assistant uses, takes `since` and `until` (a relative point such as `30m`, `12h` or `1d`, or an ISO 8601 timestamp), plus `level` and `component` (a line's bracketed tag, its subsystem, or a whole part of the subsystem's path), and narrows event records by `evt`, `job`, `run` or `task`. It defaults to the last hour and 100 records, capped at 500. A result carrying `truncated`, or `rangeStartReached: false`, did not cover the window you asked for: that is missing evidence, not evidence of absence.
- **The raw files**, or the container's stdout, or the service manager's journal, depending on how the installation is deployed.

Patterns worth knowing when you read them directly: `[event-loop] blocked for Nms` marks a stall, and no `[event-loop]` lines at all means it is fully blocked; `[ws]` and `closed before connect` are WebSocket failures; `Unrecognized key` and `Invalid option` are a config reload that was rejected, which leaves the process alive but useless; `Mark-Compact` and the fatal heap message are garbage-collection pressure.

For a live stall, `debug.eventloop` over the protocol answers instantly and never blocks, returning `lagMs`, `respondMs`, `uptime` and `memoryMB`. It is the first thing to call when the complaint is that everything feels slow.

### Reading a boot

Every boot says where its time went (v0.3.270). Two `[core-boot]` window lines are printed as each window closes (`printCoreBootWindow` in `runtime/src/gateway/core-boot-trace.ts`), so a boot that stalls before its summary still leaves them: `pre-main`, from process start to the gateway command running, the stretch in which nothing else logs, and `core`, from there to the first plugin load (config, vault, secrets, auth, migrations). Each lists its marks with their times.

The boot timing summary follows, once the boot settles and again when readiness is published; the header of `runtime/src/infra/boot-profiler.ts` documents its format. Its first line ends with `pluginWindowCpu=<cpu>ms/<wall>ms`, the process's CPU across every thread against the wall since the first plugin load (v0.3.268), which says whether the back half of a boot was work or waiting. The second line is the one to compare across releases:

```
[boot] phases (critical path, ms, in order; they add up to ready): node=338 modules=12747 core=8620 plugins=843 listen=3193 warm-up=1033 boot-steps=12028 ready=38802
```

| Phase | Runs from the phase before to | What it covers |
|---|---|---|
| `node` | `entry` | Node itself and the entry chunk |
| `modules` | `cli-entry` | The CLI and the gateway's module graph loading; nothing logs in it |
| `core` | `before-plugins` | Config, vault, secrets, auth and migrations |
| `plugins` | `after-plugins` | Model routing brought current, the boot sequence starting its steps, the plugins loading and registering |
| `listen` | `before-sidecars` | The listeners coming up |
| `warm-up` | `catalogue-loaded` | The model catalogue loading; 0 when it had loaded before the listeners were up |
| `boot-steps` | `ready` | Readiness waiting for the boot's own steps to close, capped at 60 s |

All seven always print, in that order, and they add up to `ready`, the milliseconds from process start to the readiness marker; a phase not reached prints `-`. The next line, `[boot] boot-steps held by (top-level steps, ms inside the phase): ...`, names up to three top-level steps that kept `boot-steps` open, by their time inside it. Then `[core-boot] marks` lists every mark, and the span tables follow. Spans overlap, because the boot runs its steps side by side, so their walls add up to nothing: compare boots by the phases line. The full dataset, spans with their parents, marks and phases, is written as JSON to `player-one-boot-timing.json` in the system temporary directory and overwritten on every boot. `PLAYER_ONE_BOOT_MARKS=1` also prints one `[core-boot]` line per mark as it is recorded.

Where some work runs is deliberate. Superseded models leave the config pins and routing chains at the start of `plugins`, before the boot sequence, so no route resolves to one while the boot runs (v0.3.275); that work is on the critical path by design. Other work is kept out of the boot. The workspace and skill watchers walk their trees only after readiness is published and the event loop has gone quiet, each wait capped at 60 s and 15 s, because that walk competed with the steps readiness waits for (v0.3.268). The gateway's module graph, the `modules` phase, leaves out the WhatsApp client, the LINE and Slack web clients, the MCP client, the backup export and import code, JSZip and the sandbox browser bridge until first use, and compiles its protocol validators on their first call (v0.3.271); an installation that runs WhatsApp, LINE or Slack still loads that client when the channel starts.

## The assistant or the shell

Ask the assistant inside the app first for anything that is state rather than infrastructure. Its `heal` family routes a symptom to a specialist that already knows the safe repair: a missing chat, a stale model list, a full disk, a stuck job, a hosted site that will not stay up, an Engram sleep that will not run, a project whose membership looks wrong. Those repairs are dry-run first, use the runtime's own stores, and have hard caps. The assistant also has the evidence surfaces without needing shell access at all.

Use the shell when the runtime is not answering, when the fault is in the process, the file permissions, the service manager, the container or the network, or when the log window you need has already rolled out of what the tools can reach. Those are the cases the app cannot reach, because the app needs the runtime to be up.

Between the two, do not treat a severe symptom as proof of a platform fault. Find the mechanism in the log first; until then it might be a platform issue, and saying so plainly is a better answer than a confident wrong one.

## Related

- [Operating Player One](README.md), the index for this section.
- [Configuration](../runtime/configuration.md), for `1p.json` and the environment.
- [Health endpoints](../reference/health.md) and [Environment variables](../reference/environment.md), the reference pages.
- [Anatomy of a tenant installation](../architecture/tenant-instance.md), for what lives on disk.
- [Runtime overview](../runtime/README.md) and [Protocol and connection](../runtime/protocol.md), for the process and its RPC surface.
- [Resource awareness](../subsystems/resources.md), for pressure, safe mode and the disk safeguard.
- [Jobs and orchestration](../subsystems/jobs.md) and [Flowdown overview](../flowdown/README.md), for what a restart does to work in progress.
- [Vault](../subsystems/vault.md), for the key ring and the broker.
- [Search deployment](search.md) and [Fold, full-text search and context search](../memory/search.md), for the search stack.
- [When something goes wrong](https://docs.1p.dev/guides/troubleshooting/), the customer page this explains.
