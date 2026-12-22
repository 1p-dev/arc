> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The channel health check runs every five minutes, and the health RPC serves its cache for that period

Operator, 2026-10-18: "channel health check every 5 mins". The job is `gateway-health-refresh` ("Channel health check", `pausable: false`) in `runtime/src/gateway/server-maintenance.ts`. `HEALTH_REFRESH_INTERVAL_MS` in `runtime/src/gateway/server-constants.ts` went from 60_000 to 300_000. Each run is `refreshGatewayHealthSnapshot({ probe: true })` (`runtime/src/gateway/server/health-state.ts`): every channel account probed, plus the agent and session summaries, cached as `healthCache` and broadcast (slim) to clients. Background Tasks shows the new period from the scheduler row, so the page needed no change.

## The health RPC's window: a minute of its own, tried and reverted the same day

`runtime/src/gateway/server-methods/health.ts` serves the cached snapshot to the `health` RPC only while it is younger than `HEALTH_REFRESH_INTERVAL_MS`, so the job's period doubles as the RPC's window. The first commit (9b9f7789c1) split that window out as `HEALTH_RPC_CACHE_MAX_AGE_MS` (60_000), so the RPC would be "exactly as fresh as before". It was as fresh, but not as fast, and the follow-up commit reverted it: the RPC serves the cache for one period of the job again, and `HEALTH_RPC_CACHE_MAX_AGE_MS` is gone.

Why the minute was wrong, found in review and confirmed against the real code:

- Every WS connect starts `refreshGatewayHealthSnapshot({ probe: true })` straight after hello-ok (`ws-connection/message-handler.ts`). `refreshGatewayHealthSnapshot` hands every caller the refresh already in flight, whatever its opts (`server/health-state.ts`). So a new connection's `health` call that finds the cache too old waits for every channel account's probe, one after another, with a 10 s timeout each (`DEFAULT_TIMEOUT_MS` in `commands/health.ts`).
- With a 60 s job the cache was almost always under 60 s old (the scheduler runs start-to-start), so that call answered from the cache. With a 5 min job and a 60 s window, on a quiet instance, the cache is over 60 s old four minutes in five. The reviewer's repro against the real `health-state.ts` and `health.ts`, with a faked 1,500 ms probe: a 30 s old cache answered in 0 ms, a 120 s old one in 1,500 ms.
- Who waits: `1p health` and `1p health --json` (which the bundled `runtime/assets/skills/healthcheck` skill tells agents to run; 10 s timeout, so one hung channel probe would time the CLI out exactly when a channel is broken), `1p status --all` (8 s health budget), `1p gateway status` through `gateway/probe.ts` (0.8 to 2 s budgets), the configure wizard's `probeGatewayReachable` in `commands/onboard-helpers.ts` (1.5 s, could print "Gateway: not detected"), and the unmanaged restart guard in `cli/daemon-cli/lifecycle.ts` (1 s probe that fails open).

The three ways out, and the one taken:

- (a) Accept slower `health` answers. Rejected: the CLI timeouts above.
- (b) The RPC's window is the job's period. Taken. Fast answers as before; the probe results are up to five minutes old, which is the period the operator chose for checking channels, and the agent and session summaries in the RPC are up to five minutes old too (they were up to one). Past one period the job has missed its run, and the call waits as before.
- (c) Keep the minute and stop CLI or probe-mode connects from starting a probed refresh. Rejected: past the minute the call would then run a `probe: false` refresh, which answers without probe results and replaces the job's probed cache with one that has none, for every later caller, until the next probed run.

Keeping both a one-minute summary and the fast answer would need a probe-free refresh that keeps the last probe results in the full cache (a `probe: false` refresh today drops them). Not built; it is the same second job described below.

Tests, `runtime/src/gateway/server-methods/health.test.ts`: the RPC answers at once from a cache 0, 30,000, 60,000, 120,000 and 299,999 ms old and refreshes in the background, waits at one and two periods, waits when nothing is cached or a probe is asked for, and answers UNAVAILABLE when the refresh fails. Two more run the real health cache with only the snapshot builder mocked: with the connect's probed refresh still running, a call two minutes into the period answers from the last run at once and joins that refresh in the background; a call a full period after it waits for the connect's probes.

## Every reader of the constant or the snapshot's age, and what each meant

- `server-maintenance.ts`, the job's `intervalMs`: the job's period. Now five minutes.
- `server-methods/health.ts`, the RPC cache check: first read as how fresh a snapshot must be and kept at 60 s under its own constant, then reverted to the job's period (above). It meant "is the job still keeping the cache warm".
- The hello frame (`ws-connection/message-handler.ts`) embeds the slim cache with no age check, then starts a probed refresh on every connect, so a new client's view never depended on the job. The hello policy advertises `tickIntervalMs` only. No change.
- Node events (`server-node-events-types.ts`, `server-methods/nodes.ts`): `getHealthCache` and `refreshHealthSnapshot` are passed through the context, and nothing in `server-node-events.ts` reads them. No reader.
- Channels page (`channels.status` in `server-methods/channels.ts`): probes on its own (`lastProbeAt`) and never reads the health cache. No reader.
- Channel restart check (`channel-health-monitor.ts`, "Channel restart check"): reads the channel manager's runtime snapshot, not the health snapshot, and has its own period (`gateway.channelHealthCheckMinutes`, default 5). No reader. Its comment about never sharing a tick with the refresh's probes still holds.
- UI: no staleness indicator reads the snapshot's `ts`. `ui/src/monitors/agents.ts` merges session counts and heartbeats from health broadcasts, and `ui/src/gateway/hooks.ts` reads the hello snapshot's agents. Neither reads an age. But see the next section for a stale read the slower refresh made visible.
- Background Tasks docs and skills (`docs/technical/reference/ui-routes.md`, `runtime/assets/skill-data/ui-admin`, `player-one-ui`, `admin-ui-pages`) state no period. No change.
- Comments that said the refresh runs every minute: `commands/health.ts` (session summary cost), `commands/health.session-summary.test.ts`, `health-state.ts` (sync budget), `extensions/feishu/src/probe.ts` (probe cache quota), updated. `maintenance-scheduler.ts`'s header names the 60 s refresh in the past tense and was left.

## What follows the job's period now, and was not decoupled

These read the cache's content rather than its age, so they now move at the job's pace, plus every client connect and every `health` RPC that refreshes: the agent session counts and heartbeats on the Agents page (health broadcasts), and the `instance.overview` agent roster (names, default, heartbeat, session counts) that Sidekick receives, which is built from the slim cache and pushed on each refresh and each config reload. An agent rename or a new agent reaches the overview at the next refresh: up to five minutes now, up to one before. Keeping those at a minute would need a probe-free refresh of its own every minute that keeps the last probe results in the full cache (a `probe: false` refresh today drops them), which is a second Background Tasks job the operator has not asked for. Left as a question for the operator.

## The Agents page put stale counts back after every full fetch (fixed)

Found in the same review. `ui/src/gateway/client.ts` set `snapshot.health` only from hello-ok and never from `health` events. `AgentsMonitor.fetchData` (`ui/src/monitors/agents.ts`) merges session counts and heartbeats from `gw.snapshot.health`, so every full fetch (after `agents.updated`, or a manual refresh) put the hello-time numbers back, hours old on a long-lived tab, until the next `health` broadcast corrected them. That used to be within a minute and is now up to five. It predates the change; the five-minute period made it more visible. Fix: the client replaces `snapshot.health` with each `health` event that carries an agent list, before dispatching it, and keeps the rest of the hello's snapshot. `useAgents` in `ui/src/gateway/hooks.ts` reads the same field but re-reads it only on a status change; nothing calls it today, so it was left. Test: `ui/src/gateway/client.health-snapshot.test.ts` (the snapshot takes each broadcast and keeps `bootedAtMs`; subscribers see the new health; an event with no agent list is ignored; a full fetch on a real client after a broadcast shows the broadcast's counts and heartbeat).

## Tests

`server-maintenance.test.ts`: the six-hour no-overlap test now expects at least 72 refreshes and 360 runs of each sweep; the keepalive test waits a full refresh period for the refresh's second run; a new test pins the three periods from the task rows; the sweeps test now has the sweeps alone in minutes one to four and the refresh, then each sweep, in the fifth.

## Current retrieval

- an internal note
