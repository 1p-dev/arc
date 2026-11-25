# Scheduling and webhooks

This page explains how [scheduled tasks and watchers](https://docs.1p.dev/parts/scheduled-tasks-and-watchers/) work.

Vocabulary first, because two subsystems share a word: a scheduled task has **runs**, one per fire, while a [job](jobs.md) has **phases** and **tasks**.

Three mechanisms live here. A scheduled task fires on a clock. A watcher fires on a change, and is assembled out of a scheduled task plus a notification. An inbound webhook fires when something posts to a URL the installation owns. A flow's own schedule and its per-run webhooks are a separate mechanism, described in [Triggers and providers](../flowdown/triggers.md).

Setting any of them up is agent-first: the assistant calls the `cron` tool (advertised to models as `oc_cron`) or the `webhook` tool, which reach the same runtime methods the pages call. Dashboard > Scheduled (`/cron`, headed Scheduled Jobs) and Admin > Webhooks (`/admin/webhooks`) are where the result is seen and adjusted.

## The task record

A task is one record in a JSON store, defined by `CronJob` in `runtime/src/cron/types.ts`.

| Field | What it holds |
|---|---|
| `id`, `name`, `description` | Identity. The id also seeds the schedule stagger, so it must not change. |
| `enabled` | Whether the scheduler considers it at all. |
| `schedule` | One of `at`, `every`, `cron` or `times`. |
| `sessionTarget` | `main`, `isolated`, `current` or `session:<id>`. |
| `payload` | `systemEvent` (text into the main session), `agentTurn` (a full turn), or `sessionInput` (the private timer callback contract). A job is bound only to the chat that sets it: anyone but the operator's own connection must be the runtime's tool naming that very chat as its session, in any `session:` target and, for a `sessionInput` job, in its `sessionKey`, on `cron.add` and on any `cron.update` that reshapes it (`runtime/src/agents/harness-permissions/job-maker.ts`, `jobTargetRefusal`; the review of lane G, H1 for timers and N1 for every bound job, since a bound job runs in that chat under its key, as its agent). A scheduled job's run carries its job id, then the jobs it descends from (`parentJobs`, below; `scheduledJobs` on the run, on its turn and on every message it sends, `runtime/src/sessions/turn-scheduled-jobs.ts`), and so do a timer's callback and a heartbeat jobs woke, whatever session they run in. A turn carries at most 16 jobs; a list that would pass that is kept one longer and refused by the harness rule, never cut (the review of lane G, eddd3a0a5b, L1). A `main` job wakes the chat it names only when the operator made it (`writtenBy`) or that chat made it (`makerSessionKey`); any other runs as an isolated run of its agent in its own `cron:<jobId>` session, so its words never land in another agent's live chat, and its answer stays in that session unless the job delivers it (`mainJobRunsIsolated`, `job-maker.ts`, asked by the scheduler through `gateway/server-cron.ts`; the review of lane G, eddd3a0a5b, G4). A job that changes kind does not keep the origin of the turn that set the old kind: it takes the operator's for the operator's own edit, and none otherwise. |
| `delivery` | Mode, channel, recipient, account id and the quiet-run flag. |
| `failureAlert` | After how many consecutive errors to notify, on which channel, with what cooldown. |
| `agentId`, `sessionKey` | Which agent runs it and which conversation it is bound to. A model may name `sessionKey` through the `cron` tool, so it never says who made the task. |
| `makerSessionKey` | The session that made it, or last reshaped it: stamped by the runtime from the session calling the `cron` tool, or the chat setting a timer, replacing anything the model put in the job (`runtime/src/agents/harness-permissions/job-maker.ts`). `cron.add` and `cron.update` take it only from the runtime's own backend connection, as they take `createdBy`; the patch schema has no such field, and a backup restore drops it, as it drops `writtenBy`. An edit by anyone but the operator that changes the payload, target, `sessionKey` or agent makes the editing session the maker, or clears the stamp when no session is named. A task stored before the stamp has none. As a task fires, the scheduler stamps its maker (its `writtenBy`, this stamp, and whether it is a timer) on what it starts, and the stamp travels with the task's id from there (`scheduledJobMakers`, `runtime/src/cron/scheduled-lineage.ts`), since a timer that has fired its last is gone by the time its turn, or anything that turn sends on, reaches a harness. It is what decides whether a task's turn may give a coding harness work ([Agents](agents.md#harness-permissions), `scheduled.ts`), and whether a `main` task wakes the chat it names. |
| `parentJobs` | The scheduled jobs the turn that made it descends from: stamped by the runtime from that turn, as `makerSessionKey` is, by the `cron` tool and the `timer` tool, replacing anything the model put in the job (`runtime/src/cron/scheduled-lineage.ts`). `cron.add` and `cron.update` take it only from the runtime's own backend connection; the patch schema has no such field, and a backup restore drops it. Its runs, a timer's callbacks (in their data) and a main task's wakes carry it after the task's own id, so a task a scheduled turn made is judged by that turn's jobs as well as its own (the review of lane G, eddd3a0a5b, G2: a timer a worker's job's turn set fired as if made fresh). An edit by anyone but the operator that reshapes it adds the editing turn's jobs and never takes one away; the operator's own save of its words clears it, and their other edits keep it. Beside it, `parentJobMakers` keeps each parent's maker stamp as that turn carried it, set and cleared with it and taken only as it is, so a parent that has fired its last is still judged by who made it. |
| `state` | Runtime only: next run, last run, last status, consecutive errors, delivery status, attempt count. |

The store is `<state>/cron/jobs.json`, on a fresh install `~/.1p/cron/jobs.json`, overridable with `cron.store`. Writes go through a temporary file and an atomic rename at mode `0600`, keeping one `.bak` copy, which is skipped when only runtime state changed so the sidecar holds the last real edit. Run history is separate: an append-only JSONL file per task at `<state>/cron/runs/<jobId>.jsonl`, one line per finished run, pruned to 2,000,000 bytes and 2,000 lines by default (`cron.runLog`).

### What the provenance rules cost the operator

Two regressions were accepted with the review of lane G (eddd3a0a5b). One is gone:

- A dashboard one-shot into a harness chat that had already fired was refused, since its job was gone when its turn reached the harness ([#160](https://github.com/1p-dev/arc/issues/160)). Since 23 Nov 2026 the scheduler stamps a job's maker as it fires and the stamp travels with the job's id, so it passes; only a turn an older build queued, with no stamp, is still refused this way.

The other is what the operator sees:

- Old or agent-edited operator jobs need a re-save: a job stored before the maker stamp, or one an agent has since edited, records no maker the rules accept, so its turn may not give a coding harness work and a `main` one runs on its own instead of waking its chat. The operator saving the job again makes it theirs (`writtenBy`).

The limit that remains: provenance follows messages, not content. A scheduled turn's words that it wrote into a memory or a file can still steer a later operator turn in that chat, which carries no job. G4 closes this for main's live chat, since a job anyone else made no longer runs there; a job bound to a chat runs only in its maker's own.

## Elevation

A scheduled run resolves elevated `exec` from the job's owner, through the one resolver every entry point shares (`runtime/src/agents/exec-elevation-owner.ts`): a pure function of the config, the agent and the session's owner identity. The grant is therefore the `tools.elevated.allowFrom` entry the operator already wrote for that person on that channel, and the level the owner resolves at travels with the run.

**A resolved level is availability, not a request.** What the level means is the exec table's rule (`runtime/src/agents/bash-tools.exec-elevation.ts`), the same for every entry point: only `full` elevates a command the run did not ask to elevate, because `full` is the one level that runs without asking anybody. `on` and `ask` are availability, a command may ask for elevation, but a scheduled run has nobody to answer the approval that asking raises, so an unattended run that asks at `on` or `ask` is refused by name (which gate, and the keys that make it runnable) rather than held for a card that expires unanswered. So `full` is the level to set for a task that must hold host shell access unprompted; `on` lets a task that explicitly requests elevation run only where the command is already allow-listed.

The owner is read in one order, most specific first. `createdBy` is the channel identity stamped on the job by the turn that created it, and it is accepted on `cron.add` only, never on a patch. Failing that, `sessionKey` is parsed back to its provider, account and direct peer, which identifies a task created in a channel DM. Failing that, a `main` or `dashboard` session key is a webchat identity with **no sender**: it resolves only when `tools.elevated.allowFrom.webchat` carries a `*` entry, because the matcher answers a wildcard before it looks at the sender and answers nothing else without one. A tenant is provisioned with that wildcard.

Everything else, a group or channel room, a subagent key, no session key at all, resolves nothing, and those runs reach `exec` unresolved: an explicit `elevated: true` there is refused for want of a decision, not for want of configuration. `payload.elevated: "off"` puts a job in that state deliberately. A subagent spawned from a run resolves its **parent session's owner again** through the same resolver, never a copied decision, so removing an allow-list entry takes effect on the next spawn with no cache to wait out.

## Schedules, timezones and the spread on the hour

`at` is a single absolute time, `every` an interval anchored to a fixed point, `cron` a five or six field expression evaluated by croner, and `times` a list of rules, each with its own weekdays (`days`, `mon` to `sun`; absent means every day) and its own 24-hour `HH:MM` times (up to 24 rules of up to 24 times, stored unique and sorted), so "Mondays at 14:00 and 16:00, Thursdays at 13:00 and 20:00" is one job. The next run of a `times` schedule is the earliest upcoming time of any rule; `cron/times.ts` owns its rules and compiles each rule to one croner pattern per distinct minute, so DST is croner's (a skipped time runs once an hour later, a repeated one runs once). A flat `{times, days}` is accepted on input as one rule and never stored. A `cron` or `times` schedule takes an optional `tz`, an IANA name such as `Europe/London`. Without one the schedule runs in the runtime's own timezone, from its `TZ` or the host default, so a wall-clock schedule can land hours out with no error to explain it.

One task with several clock times is one job with several rules, never a job per time or a clone per day. The `cron` tool's description teaches agents exactly that with a worked example, and so does the `cron-scheduling` skill (since 0.3.267). In the editor the Times tab is the first of four (Times, Cron, Interval, One-shot): one row per rule, each with its own weekday toggles and times, under one timezone field shared with the Cron tab (`ui/src/components/cron/CronJobForm.tsx`). A new job still opens on Cron. `cron.status` returns the runtime's own `timezone`, which the editor shows as the placeholder of an empty timezone field, and saving an edit sends `schedule` only when a schedule field changed (`formToUpdatePatch` in `ui/src/components/cron/cron-utils.ts`, 0.3.266), so an interval keeps its anchor and a job with no timezone is not given the browser's.

A recurring top-of-hour expression (minute `0` with a wildcard hour, such as `0 * * * *`) picks up a default stagger of five minutes. The offset is the SHA-256 of the task id modulo the window, so it is stable for the life of the task and tasks spread across the window instead of all waking at `:00`. Set `staggerMs: 0` for an exact fire. Fixed-hour expressions such as `0 9 * * *` are not staggered.

## Delivery

Delivery is a separate step from the run, with four modes.

| Mode | What happens |
|---|---|
| `none` | The turn runs and nothing is sent. Correct for a nudge into the main session, or a task whose effect is a write somewhere else. |
| `announce` | The output goes to a configured messaging channel, addressed by `channel` plus `to`, with `accountId` where a channel has several accounts. |
| `webhook` | The output is POSTed to an http or https URL in `delivery.to`, through an SSRF guard that blocks private, loopback, link-local and cloud-metadata targets on both the literal host and its resolved address. |
| `chat` | An isolated run's final answer is posted into the chat that created the task, `delivery.sessionKey`, as the agent's message marked with the task's name; a failed run posts one short line instead. It starts no turn there. |

Only messaging channels are channel delivery targets. Voice is not one, and neither is the web chat, which has no push: the web chat gets a task's answers through the `chat` mode instead.

A `chat` delivery posts into the one chat whose canonical key the task recorded when it was created, never another and never the agent's last conversation (#532). `runtime/src/cron/service/chat-post.ts` builds the post when a run ends, however it ends (the timer, a manual run and the startup catch-up all pass `executeJobCoreWithTimeout`), from `runtime/src/cron/chat-delivery.ts`; `runtime/src/gateway/cron-chat-delivery.ts` writes it. The row is an assistant row (`model: "gateway-injected"`) carrying `playerOneScheduledTask: { jobId, jobName, runAtMs, status }`, appended in the chat's session lane behind any running turn and under the transcript write lock, then recorded in the chat catalogue so the chat shows it as its latest message and as unread. It is not a typed system entry, because the answer can quote what the run read and a system entry reaches the model as platform context. A chat that is gone, in the Trash or no longer a person's web chat is not posted into: the run's answer stays in its run history, the delivery reads `not-delivered` with `deliveryError` naming why, and it is not a failure the owner is told about. A quiet run posts "Nothing to report." with the task's label unless `deliverWhenQuiet` is false. The built-in channel vocabulary is `runtime/src/canon/channel-ids.ts`, widened at runtime by channels from extensions. See [Channels and communication](channels.md).

`cron.add` and `cron.update` settle where an `announce` task's answers go by calling `checkCronDeliveryResolvable` in `runtime/src/cron/delivery-preflight.ts`, which asks `resolveDeliveryTarget`, the same resolver the dispatch path uses, so there is no second and weaker judgement of what is deliverable. A destination the task names (a channel or a recipient) is kept as given, and the task is refused when it cannot resolve. A task naming neither may take its destination only from the conversation it is bound to, never from whatever conversation the agent last spoke in; when that conversation cannot receive a channel delivery, an isolated task made in a person's web chat is created with delivery `chat` and that chat's key, and any other (no chat, a helper's chat, a task bound to its chat) with delivery `none`, each run's answer kept in its run history. A `chat` delivery asked for by name is recorded against the task's own chat (`sessionKey`) and refused for any other, or when that chat is gone or in the Trash. Jobs stored with `none` before `chat` existed keep it. `cron.update` re-checks only when the patch restates the destination, so renaming a task does not fail on a target it has always carried. The cron tool's `add` and `update` answers carry `resultsGoTo`, a sentence saying where the answers go (`runtime/src/cron/results-destination.ts`).

A scheduled delivery fires on every run, quiet ones included, because a report that fails to arrive looks exactly like a dead schedule. `delivery.deliverWhenQuiet` defaults to true for scheduled tasks and false for hook-triggered runs.

## The run record

Work outcome and delivery outcome are recorded separately, in the task state and in each run-log line.

- **Run status** is `ok`, `error` or `skipped`: did the turn do the work.
- **Delivery status** is `delivered`, `not-delivered`, `unknown` or `not-requested`, with `deliveryError` carrying the detail.

A turn that succeeded but whose message did not land is `ok` plus `not-delivered`, because a delivery miss does not fail the generation. The exception is a delivery-target failure, `error` with `errorKind: "delivery-target"`, since there was no destination at all. A run starting more than three hours late still runs and bills, then drops the delivery as stale. `cron.runs` filters on both axes.

## Failure, pause and resume

The scheduler holds one timer for the nearest deadline, clamped to sixty seconds so a long wait re-checks rather than drifts, with a two second floor between fires of the same task. It runs one task at a time by default (`cron.maxConcurrentRuns`), and on startup replays at most five missed tasks and defers the rest, so an outage causes one small burst rather than a backfill of every slot missed.

A timer's callback (`sessionInput`) is queued for its chat when it fires, and a chat in a turn takes it only when that turn ends. A one-shot's job is deleted as soon as the queue accepts it, so the `timer` tool's `list` reads the chat's queue too (`cron.callbacks`, `runtime/src/agents/session-input/queued-timer-callbacks.ts`) and shows a fired callback as `waiting-for-chat`, with when it was due, until a turn takes it; a job the load governor deferred shows as `deferred-by-load-governor`. A callback that reaches its chat a minute or more after it was due opens with a line saying when it was due and where the time went, and logs `evt=timer_callback_late` (`runtime/src/agents/session-input/timer-callback-lateness.ts`); the scheduler logs a callback it fired late itself. Its due time is a one-shot's own `at`, since a deferral moves `nextRunAtMs` (T-aadc9215833d: on 20 Nov 2026 a callback due at 11:18 was in neither list at 11:30 and arrived at 11:36).

A failing repeating task slows down and carries on. Consecutive errors drive a backoff of 30 seconds, 1 minute, 5 minutes, 15 minutes and then 60 minutes, and the next run is whichever is later, the natural slot or the backoff. It is never switched off for failing, so `failureAlert` (two consecutive errors, an hour of cooldown) is the only signal. A one-shot `at` task differs: it disables itself after a successful or skipped fire, retries a transient error up to three times, and on a permanent one disables while staying in the list so the error can be read. The single automatic disable is a schedule that cannot be computed, after three consecutive failures, with a system event saying so.

Pause is not a freeze. Clearing `enabled` drops the stored next-run time, so the next slot is not taken, and resuming computes a fresh one from the current time with no catch-up for the gap. On the page that is the switch on each row, labelled Pause or Resume for what it will do, and the Pause or Resume button on a job's own page. The list (`ui/src/pages/CronJobs.tsx`, `ui/src/components/cron/`, redesigned on 2026-10-13) groups jobs Running now, Needs attention, Up next and Paused, with a Status dropdown (All jobs, Active, Needs attention, Paused) and a Sort dropdown in the URL; each row has the schedule in words, its last result over a strip of recent runs read from one `cron.runs` page across the scope, and its next run. `/cron/<jobId>` is the job's own page (its facts, every run, and what it tells its agent) and `/cron/<jobId>/<runTs>` opens one run on it. Neither page polls while idle: it arms one timer on the nearest next run and polls every 5 seconds only while a job runs. The row menu's Clone (0.3.266) opens the editor on `Copy of <name>` with the original's schedule and timezone, and saving creates a new job. A read-only panel below mirrors schedule triggers declared inside flow files, each row linking into the Flows page where they are changed. The Dashboard's Running and recent list (`/dashboard`) is the wider view.

When the scheduler is off globally (`cron.enabled: false` or `PLAYER_ONE_SKIP_CRON=1`), `cron.add` and `cron.update` still succeed and return a normal-looking task, and nothing fires. `cron.status` is the check.

## Watchers

A watcher is the event-driven variant, and a pattern rather than a record type. The durable shape is a recurring isolated task whose prompt fetches the current value, calls the `watch-state` self-action to compare it against a hash of the previous observation, delivers only when `changed` is true and `firstObservation` is false, and calls `disable-self` once the condition is met. Both self-actions resolve the calling task from its own session key, and `PLAYER_ONE_CRON_JOB_ID` is injected into the run's shell environment for watchers written as raw shell. The lighter shape is a one-shot `inotifywait` on a single path, which lasts until it fires or the runtime restarts. The shipped `watchers` skill covers both and requires a notification self-test in the foreground before anything is armed, because the failure mode of a watcher is the notify half dying quietly.

## Inbound webhooks

Inbound endpoints live in one registry owned by the runtime, in the orchestration store at `<state>/jobs/orchestration.db`, with `runtime/src/infra/webhook-endpoints.ts` owning the rows: one row per endpoint whatever it dispatches to, carrying its own auth, an optional IP allowlist and expiry, a content-type allowlist, a fire count and a last error. Six kinds exist, three of them served by the runtime's hook route.

- **`notify`** renders a message from the posted body and delivers it to a channel, with no agent turn. Without a `messageTemplate` it falls back to a neutral string rather than relaying the body, so a template-less endpoint cannot push attacker text into a chat.
- **`agent_turn`** runs one isolated agent turn on the body and delivers the result. The body is marked external content and never granted the unsafe-content bypass.
- **`session_notice`** delivers a run's result into the one session that minted the URL ([A run's report back](#a-runs-report-back) below).

The address is `<public base>/webhooks/<name>`. Give out that form: the runtime serves the same endpoints under its own `hooks.path` (default `/hooks`), but only `/webhooks` is routed to it by standard ingress. Names are limited to RFC 3986 unreserved characters, and an omitted name gets an unguessable one that is itself the secret, since agent-created endpoints use path auth only and the shared bearer token is not accepted on them.

Creation is gated twice and fails closed: `PLAYER_ONE_PUBLIC_URL` must be set, and `hooks.enabled` must be true with a token configured. An agent-created endpoint also may not deliver to an arbitrary recipient, since the target goes through the same `resolveDeliveryTarget` the scheduled-task path uses, and `agent_turn` honours `hooks.allowedAgents`.

An inbound POST is handled in this order, in `runtime/src/gateway/webhook-dispatch.ts`:

1. Resolve the endpoint by name, decoding the path segment exactly once.
2. Authenticate against that endpoint's own credential and its CIDR allowlist. Failure is recorded as a failed fire.
3. Check the content-type allowlist where the endpoint sets one.
4. Parse the JSON body. An empty body is allowed, and a non-object is treated as empty.
5. Deduplicate on `Idempotency-Key` or `payload.idempotencyKey`, returning the earlier result rather than firing twice.
6. Dispatch by kind, and record the fire outcome against the endpoint.

A disabled endpoint answers 403 and an expired one 410, rather than a 404 that explains nothing.

Admin > Webhooks (`/admin/webhooks`) lists every endpoint with its kind, source, fire count and last fire, filters by kind, and revokes the revocable ones. Endpoints declared in config are listed but not revocable there, because the config reconcile would put them back. Creating one is an agent action, by design.

### A run's report back

A long run on another machine (a test on the arc's runners, a build) tells the session that started it how it ended, whether that session's turn was cut short, is still going, or ended long ago (Frank, 24 Nov 2026, after an afl run finished green and nobody heard). The session calls the `run_notice` tool (`runtime/src/agents/tools/run-notice-tool.ts`), which mints a `session_notice` endpoint (`runtime/src/run-notice/mint.ts`): bound to the calling session and no other, one use, expiring (6 hours by default, 48 at most), path-authenticated with a random name, JSON only and at most 4 KB. The tool refuses a sandboxed session and needs `PLAYER_ONE_PUBLIC_URL`, but not `hooks.enabled`: with the inbound hooks off, the hook route still answers a POST to an active `session_notice` endpoint on `/webhooks/` and leaves every other name to the plugin's ingress (`serveSessionNoticeWithoutHooks` in `runtime/src/gateway/server-http.ts`).

The URL is the only credential, so whoever posts is treated as outside. The body is read strictly (`runtime/src/run-notice/payload.ts`): `status` (`pass`, `fail`, `error` or `stopped`) and, optionally, `rc`, `sha`, `runner`, `seconds`, `log`, `task` and `check`, each of a fixed shape. A value outside its shape refuses the post with 400, and any other field is ignored. The runtime writes the notice's words itself from those fields (`runtime/src/run-notice/notice.ts`), because the session that gets it may be a coding harness with a shell. The notice is a typed `run-result` system turn delivered through `deliverSystemSessionInput`, keyed on the endpoint, as a lock's grant is ([Locks](locks.md)): it waits behind a running turn and starts one in an idle chat, and the turn has the chat's own tools. A delivered post spends the endpoint (`one_shot_fired`); one the session could not take answers 502 and keeps it, so the poster's retry can land. These endpoints are left out of `webhook.list`, so listing webhooks never hands one out. A URL that expires with no result delivered tells its session so, once: the `run-notice-expiry` maintenance job (`runtime/src/run-notice/expiry-sweep.ts`, every five minutes, at most 50 a pass) finds each expired `session_notice` endpoint that is still unrevoked, which a delivered post would have spent, and sends a `run-result` turn marked `status: "expired"` in its data, keyed on the endpoint, saying the run never reported back before the expiry and that the session should check the run itself and get a new URL for any new run. The endpoint is then revoked as `expired`. A session that no longer exists is revoked and skipped; a delivery the queue refused is tried again on the next pass and given up a day after the expiry. Its log lines carry the endpoint id and the session key, never the URL.

The arc's runner scripts post it for you: `RUN_ON_NOTIFY_URL=<url>` before `scripts/runners/run-on.sh`, `LOCK_NOTIFY_URL=<url>` before `scripts/lock.sh run`, and `scripts/runners/notify-result.sh <url> <status> ...` for anything else, each reading the URL from the environment so it never reaches a log ([scripts/runners/README.md](../../../scripts/runners/README.md)).

## Related

- [Triggers and providers](../flowdown/triggers.md)
- [Jobs and orchestration](jobs.md)
- [Channels and communication](channels.md)
- [Sessions and chat history](../runtime/sessions.md)
- [Configuration](../runtime/configuration.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
- [Scheduled tasks and watchers](https://docs.1p.dev/parts/scheduled-tasks-and-watchers/)
