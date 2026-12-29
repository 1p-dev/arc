---
name: cron-scheduling
description: "Rules and guardrails for creating, editing or advising on scheduled tasks and cron jobs with the oc_cron tool (every morning, each Monday, a one-shot reminder at 3pm): running-cost warnings and bounding work that grows, schedule kinds and timezone, delivery modes and sending results to a person or channel, session targets, model pins, run and delivery status, failure alerts, wake versus scheduled task. Read before using the cron tool. Recurring work with ordering or state is a flow (work-router); the lane choice is schedule-router."
tags: [configure]
metadata:
  player-one:
    tools: [oc_cron]
    emoji: "⏰"
    always: false
disable-model-invocation: true
---

# Cron Scheduling

Read this whenever you create, edit, or advise on a scheduled task. It covers the parts of the `oc_cron` tool that bite: delivery, session targets, model pins, and how a run's outcome is reported.

This is the **CRON tier** in `work-router`: one agent runs one self-contained prompt on a schedule, at low overhead, with no compile lifecycle. Recurring work with steps, waits or branches, or that runs more often than a scheduled task should, is a flow, not a scheduled task; `work-router` draws that line. A scheduled task that grows into that later becomes a scheduled flow, a cron trigger that fires a `FLOW.md` (`flow-select`): propose it and let the operator decide.

Whether a deferred request belongs on this precise lane at all -- versus the approximate, coarse-interval Sentry lane ("remind me sometime later", recurring ambient checks) -- is decided in `schedule-router`. This skill is the contract for the precise lane once you are already here; it does not re-make that lane choice.

**Call it a "scheduled task" when talking to users, never "cron".** "Cron" / "cron job" is fine in your own reasoning and throughout this skill, but it is internal jargon to an operator -- say "scheduled task" or "schedule".

## Cost and safeguards -- read before creating any recurring task

A recurring task spends tokens **every time it fires, and keeps firing until someone disables it.** Each run is a full agent turn, and the bill is run-frequency times per-run cost -- a 5-minute interval is roughly 288 runs a day, every day. That adds up silently. Treat creating a recurring task as committing the operator to an ongoing spend:

- **Tell the operator the running cost** in plain terms as you create it ("this runs about N times a day and uses tokens each run"): a single prompt on a timer is set up without asking which mechanism (`work-router`), but they should know it is a standing spend.
- **Keep the interval as long as the goal allows.** Default to the least frequent schedule that still works: set clock times (`times`, or a `cron` expression for daily or weekly) beat an `every` interval; hourly beats sub-hourly. **Never default to minute-level intervals** -- only use them on an explicit, stated need. Recurring work, as against a plain reminder, that runs more often than `work-router` allows a scheduled task is a flow. They are the quickest way to drain a token budget.
- **One-shot for one-time needs.** "Remind me at 3pm" is a single `at` job with `deleteAfterRun`, not a schedule that fires forever.
- **Pin down where it runs and where output goes.** Confirm the `agentId`: a *missing* one uses the default agent, while an explicit unknown id is rejected. If a task's registered agent is later deleted, the task fails closed until it is repointed or deleted. Confirm the delivery target too (channel + recipient). A task that runs but delivers nowhere, or to the wrong chat, is pure waste -- see the announce rule below.
- **Cheap nudges go on `main`, not `isolated`.** A `main` + `systemEvent` rides the next Sentry pass instead of spawning a fresh agent turn; reserve the costlier `isolated` + `agentTurn` for tasks that must produce output.
- **Don't pin an expensive model on a frequent task** -- the pin multiplies every run. Leave `model` unset unless the task genuinely needs a specific one.
- **Set a `failureAlert` on anything recurring -- and know it only notifies, it does not stop the task.** A one-shot `at` job disables itself when it errors out (after retrying a *transient* error -- rate-limit, network, 5xx -- a few times first, unless the run has already used any tool beyond a few read-only ones or started a command-line model; then any error stops it, and its owner is told unless `failureAlert` is `false`), but a recurring `every`/`cron`/`times` job that fails on *every* run is **never auto-disabled** -- it just slows via backoff (a floor of about one run an hour for sub-hourly tasks; longer intervals keep their natural cadence) and keeps spending a full agent turn on every failed attempt forever. You are told either way (see Failure alerts): when the notice lands, fix or disable the task promptly. A recurring job *can* bound or stop **itself** from inside its own runs -- keep a durable attempt count, change its own cadence, and delete/disable itself on success or budget -- via the `cron-self-manage` skill.
- **Bound long runs with `payload.timeoutSeconds`.** Left unset, an agent turn is capped only by a 60-minute safety ceiling -- a wedged provider call or tool loop bills for up to an hour, and since the cron lane runs one task at a time it also blocks every other due task behind it. Set a positive value sized to the task. **Never pass `0` or a negative number** -- that does not mean "default", it removes the cap entirely and lets the turn run unbounded.
- **Don't let the prompt trigger a double run.** If an isolated task's first turn returns only a short status ack ("on it", "working on it") with no real result, the runner automatically fires a *second* full turn to force a completion -- roughly doubling the per-fire cost. Tell the task to return the final answer directly, not a status update.
- **Disable or delete stale tasks.** An enabled task keeps spending whether or not anyone reads its output.

## Bounding work that grows with the operator's data

A recurring task has a fixed time budget and a workload that does not: unread mail, open issues, rows in a sheet, files in a folder. It runs for months, the collection grows, and one day it stops finishing -- and because a run that fails to clear its backlog meets a larger backlog next time, it degrades from there rather than recovering. The operator sees "checking..." and nothing else.

- **Cap the iteration in the prompt, and make the task report that it capped.** "Handle the 20 most recent and say how many were left" keeps working at any inbox size; "handle the unread mail" eventually does not.
- **The cap belongs in the prompt, not in `timeoutSeconds`.** Raising the timeout buys a longer failing run; it does not bound the work.
- **Size the cap on round trips.** The budget is items times (fetch + classify + act), each one a separate tool call costing seconds rather than tokens -- three to five seconds each is typical, so a hundred items is a quarter of an hour before the model has reasoned about anything.
- **Let the data source do the selecting.** A prompt that asks the agent to compare, subtract or reconcile two lists of identifiers is doing bookkeeping in reasoning; write disjoint queries so there is nothing to subtract.
- **Deliver first, narrate second.** Produce and send the report, then write any longer account. A restart or an abort during composition loses a write-up that was never sent.

## Schedule and timing

**One task is one job, whatever its timing.** Pick the schedule kind that says the operator's timing directly:

| Kind | Shape | For |
|---|---|---|
| `times` | `{ "kind": "times", "rules": [{ "days": ["mon"], "times": ["14:00", "16:00"] }, { "days": ["thu"], "times": ["13:00", "20:00"] }], "tz": "Europe/London" }` | Named clock times: "at 9", "8am and 5:30pm on weekdays", "Mondays at 2 and 4, Thursdays at 1 and 8" |
| `cron` | `{ "kind": "cron", "expr": "0 9 1 * *", "tz": "Europe/London" }` | What a list of times cannot say: every 15 minutes, the 1st of the month |
| `every` | `{ "kind": "every", "everyMs": 3600000 }` | A fixed interval from when it starts |
| `at` | `{ "kind": "at", "at": "2026-06-22T15:00:00+01:00" }` | Once |

A `times` schedule holds up to 24 **rules**, and each rule has its own weekdays (`mon`..`sun`; leave `days` out for every day) and its own 24-hour `HH:MM` times (up to 24). It runs at the earliest upcoming time of any rule. So different days with different times are more rules in the same job -- never a second job, and never a clone to edit. Separate jobs for one task split its run history and its failure notices, and drift apart the first time one of them is edited. The times are exact, with no stagger: a time the clocks skip for summer time runs once, an hour later, and a time they repeat runs once.

- **Set a timezone on any wall-clock schedule.** A `cron` or `times` schedule with no `schedule.tz` runs in the *runtime's* timezone (its `TZ` env or host OS default, often UTC or a datacentre zone), not the operator's and not necessarily UTC -- so a `0 9 * * *` "9am" briefing can land hours off with nothing in the schedule to explain it, and no error. For any "9am" / "every morning" / daily-or-weekly-at-a-time job, confirm the operator's zone and set `schedule.tz` to an explicit IANA name (e.g. `"Europe/London"`).
- **Top-of-hour expressions are auto-staggered 0-5 min.** A recurring top-of-hour expression (`0 * * * *`, `0 */2 * * *` -- minute `0` with a wildcard hour) fires at a deterministic per-job offset of 0-5 minutes past, to spread load across jobs. So a `:00` job runs at `:00`-`:05`; that is not a broken scheduler. If you need an exact on-the-hour fire, set `schedule.staggerMs: 0`. Fixed-hour expressions like `0 9 * * *` are not staggered.
- **Catch-up after downtime is one replay, not a backfill.** A task that missed runs during an outage fires at most *once* on restart -- it does not run once per slot it missed. On startup up to 5 missed jobs run immediately (each a full turn), so a deploy or crash can cause a small one-off burst. If every individual occurrence must happen, that is a flow with its own state, not a scheduled task.
- **Disabling clears the next-run time.** `enabled: false` does not pause-in-place: it drops the stored next-run time, and re-enabling computes a fresh next slot with no catch-up for runs missed while off. Disable/re-enable resumes cleanly forward, it does not recover the gap.
- **A saved task is not a running task.** If the scheduler is globally off (`cron.enabled: false` or `PLAYER_ONE_SKIP_CRON=1`), `add`/`update` still succeed and return a normal-looking job, but nothing ever fires -- with no hint in the tool response. Before relying on a new recurring task, check `oc_cron action:"status"` shows `enabled: true`.

## Delivery modes

| Mode | What happens | When to use |
|------|-------------|-------------|
| `none` | Agent runs, no output is sent anywhere | Health checks, state updates, main-session nudges |
| `announce` | Agent output is delivered to a messaging channel | Briefings, reports, digests -- anything the user should see |
| `webhook` | Agent output is POSTed to a URL | External integrations, pipelines |
| `chat` | Each answer is posted back into the web chat the task was made in, as your message marked with the task's name; it starts no turn there | A recurring isolated task asked for in the web chat, where the person will read it |

**A scheduled delivery fires on every run, quiet ones included.** A run that turns up nothing notable still arrives, as `Nothing to report. (Morning briefing, job 1667be77)`. The label names the schedule, which is what lets a reader or an agent attribute the message when several quiet jobs share a channel. Where the agent wrote its own narration around the Sentry ack token, that narration is delivered instead, unlabelled, since it already identifies itself. The token is stripped either way and only ever reaches the agent's own lane. This is deliberate: a report that silently fails to arrive is indistinguishable from a dead schedule or a broken channel, and the heartbeat is half the value of scheduling one. Set `delivery.deliverWhenQuiet: false` when the operator explicitly wants to hear from a task only when it has something to say. A run that **failed** never gets a quiet notice -- failures stay failures and go through `failureAlert` / the run's error.

```json
{ "delivery": { "mode": "announce", "channel": "telegram", "to": "123", "deliverWhenQuiet": false } }
```

`webhook` requires `delivery.to` to be an http(s) URL, and the POST runs through an SSRF guard: it blocks private, loopback, link-local and other special-use IPs plus cloud-metadata hosts (e.g. `metadata.google.internal`), checking both the literal host and where its DNS resolves, including across redirects. A blocked target is logged and the delivery is dropped, not sent. There is no positive *allowlist* though -- any reachable public endpoint is allowed -- so still point webhook jobs only at endpoints you control, and never let a webhook task's prompt emit secrets.

## Where a task that names no channel delivers

A task that names no `delivery.channel` and no `delivery.to` delivers to the conversation it belongs to: the chat it was made in. When that chat is on a messaging channel (a Telegram or WhatsApp direct chat, say), each run's answer is sent there. When it is a person's web chat, an isolated task gets delivery `chat`: each run's final answer is posted back into that chat as your message, marked with the task's name, and a failed run posts one short line; it starts no turn, so nobody is woken and you are not asked to reply. When there is no chat to post into (the CLI, a helper's or worker's chat, a task bound to its chat with `current`), the task is created with delivery `none`: each run's answer is kept in its run history (`oc_cron action:"runs"` with its `jobId`, and the task's runs on the Scheduled Tasks page) and nothing is sent. The `add` and `update` answers carry `resultsGoTo`, one sentence saying where the answers go: tell the operator, and offer a channel when they will want to be pinged.

A `chat` delivery posts only into the chat the task was made in: you cannot point it at another chat (that is refused), and it never falls back to the chat you spoke in last. If that chat is deleted or moved to the Trash, runs carry on and their answers stay in the run history, marked not delivered with the reason. To switch a task, update its delivery: `{ mode: "none" }` to keep answers in the run history only, a channel and recipient to send them, or `{ mode: "chat" }` to post them back into the task's own web chat. Tasks saved with `none` before `chat` existed keep `none` until changed.

A destination you **name** is checked when you create or edit the task, and one that cannot resolve is refused with the resolver's own message, for example when several channels are configured and `delivery.to` came without `delivery.channel`:

> "this task has nowhere to deliver: Channel is required when multiple channels are configured"

Read that as "name a channel that exists here". A task saved before this check existed fails at delivery instead: the agent turn runs, and the run is marked **`error`** with `errorKind: "delivery-target"`.

What to do:

1. When the answers must reach a particular place, set `delivery.channel` (and `delivery.to`) explicitly, e.g. `"discord"`, `"telegram"`, `"email"`.
2. If the user does not say which channel, check what is configured (runtime status) or ask.
3. An unnamed channel or `"last"` means "the conversation this task belongs to", never "whatever the agent spoke in most recently".
4. If a missing target should be tolerated rather than fail the run, set `delivery.bestEffort: true`.

```json
{ "delivery": { "mode": "announce", "channel": "discord", "to": "general" } }
```

**The web UI is not a reminder destination.** A reminder only works if it reaches the operator where they will notice it, and the web chat does not notify them: there is no web push. A task asked for in the web chat with no channel named posts its answers back into that chat, where they wait until the operator opens it; nobody is pinged. So when the operator asks for a reminder *from* the web UI and names no channel, **ask which messaging channel to ping them on** (telegram, email, …). For a report they will read when they next look, the chat is fine.

**`"last"` also drifts when it does resolve.** On a multi-channel runtime it re-resolves every run to whatever channel and recipient last touched the bound session, so an unrelated inbound message on another channel between runs silently redirects the task (a Telegram job starts posting to Discord, or to a stale recipient) with no error: `status: ok`, delivered, wrong chat. For any recurring `announce` on a multi-channel runtime, pin `delivery.channel` **and** `delivery.to` explicitly; reserve `"last"` for single-channel runtimes.

## Delivering to a person or channel

Once `delivery.channel` is pinned, `delivery.to` is the recipient on that channel -- and the cron delivery path resolves it against the **channel/provider**, not the Arc address book. So `to` must be something that channel can address directly:

- **Email** (`channel: "email"`): `to` is a raw address -- `name@example.com`, and you can comma- or semicolon-separate several. There is no separate subject field: with none given, the **first line of the run's output becomes the subject** (trimmed to ~78 chars), so write the task's prompt to lead with a real subject line, not a greeting. On a runtime with more than one email account, set `delivery.accountId` explicitly -- otherwise it sends from whichever account the cron path resolves (session-bound, agent-bound, or failing those the first configured account), which may be the wrong address.
- **Telegram** (`channel: "telegram"`): `to` is a chat id or a peer the runtime already knows.

**A saved contact's name does not resolve on this path.** The scheduled-task delivery path resolves `delivery.to` only against the channel/provider (raw addresses and channel id-like handles); it never consults the contacts directory. A bare name like `delivery.to: "Sam"` is **not rejected at resolution time** on this path -- for email it is passed through verbatim and then fails at send (not with a clean "Unknown target"); for channels that enforce an allow-list it fails with a channel-specific error. The contacts directory is reached only through the agent's own tools, and even there by **id**, not free-text name: `notify_human` / `ask_human` take `target:{kind:"contact", id:"..."}` or the list's primary operator (`target:{kind:"operator"}`). So to send a scheduled task to a saved person: look them up first via `contacts-manage`, take their address or handle for the chosen channel, and pass that raw value as `delivery.to`. If they are not in the directory, add them first with `contacts_manage` (`contact.create` + `channel.add`) -- see `contacts-manage` -- then deliver. (A bridge that resolves a saved name directly on this path is planned; until it lands, pass the raw address/handle.)

## Session targets

| Target | Typical payload | What it does |
|--------|-----------------|--------------|
| `isolated` | `agentTurn` | Fresh session each run, no conversation carry-over. Produces output to deliver (briefings, reports). **Default.** |
| `main` | `systemEvent` | Injects a nudge / state update into the main agent session; acts on the next Sentry pass (or immediately, per `wakeMode`). |
| `main` | `agentTurn` | **Not supported** -- skipped at run time with `main job requires payload.kind="systemEvent"`. To nudge the main session use `main` + `systemEvent`; for an agent turn that produces output use `isolated` / `current` / `session:<id>`. |
| `current` | `agentTurn` | Binds to the chat the task was created in (resolved to that session at creation time). **Its answer appears in that chat**, so no channel delivery is added by default -- add one only if the output should also go somewhere else. |
| `session:<id>` | `agentTurn` | A persistent named session reused across runs, so context carries between runs (unlike `isolated`). |

- `systemEvent` only pairs with `main`. Do not combine it with `isolated`/`current`/`session:<id>`.
- For output delivered to a messaging channel, use `isolated` + `agentTurn` + `announce` with an explicit `channel`. For output the person will read in the chat they asked from, bind the task to that chat (`current`) and leave delivery alone.
- **`current` and `session:<id>` reuse one transcript forever.** Only `isolated` starts clean each run; named/current sessions accumulate context across every run (input-token cost grows without bound, and yesterday's state bleeds into today), and the cron reaper never resets them. Pin a named session only when carry-over is the actual goal; for recurring reports or checks, keep the default `isolated`.

## Delivery + session target combinations

| Session target | Delivery mode | Result |
|---------------|--------------|--------|
| `isolated` | `announce` | Runs in isolation, result delivered to channel. Standard pattern. |
| `isolated` | `chat` | Runs; each answer is posted back into the web chat the task was made in, with no turn started. What an isolated task made in the web chat gets when it names no channel. |
| `isolated` | `none` | Runs; each answer is kept in the run history and nothing is sent. What an isolated task made with no chat to post into gets when it names no channel. |
| `current` / `session:<id>` | `none` (the default) | Runs in that conversation; the answer is in its transcript, waiting to be read. This is what a task asked for inside a chat should normally be. |
| `main` | `announce` | Runs in main session AND delivers to channel. Usually redundant. |
| `main` | `none` | Runs in main session. Output visible only in chat. |

## What an isolated run actually gets

An `isolated` run is a fresh session, and that has consequences worth designing around:

- **No skills are pre-loaded.** The session starts with an empty loaded-skill list. The workspace bootstrap (AGENTS.md etc.) is injected by default, and the workspace's skills are *advertised* (filtered by the agent's skills config) so the run can `skills_load` them on demand -- but none is loaded up front, and the `agentTurn` payload has no skills field to declare one. A payload that just says "triage the email" may run without the behaviour rules or skill tools it needs, and nothing flags the omission. If the task *depends* on a skill, force it from the message text, e.g. `MANDATORY FIRST STEP: skills_load({ skills: ["email-triage"] })` -- the tool takes an object (`{ skill: "name" }` or `{ skills: ["a", "b"] }`), not a bare array.
- **`lightContext` strips project identity, not just tokens.** `payload.lightContext: true` drops the entire workspace bootstrap, so the run no longer knows which project or tenant it is in and behaves like a generic agent. It is not a free token-saver -- use it only for trivial, self-contained nudges whose prompt already carries everything the turn needs. (An empty skill list and `lightContext` are the two causes of the "my scheduled task ran like a limited/passthrough agent" complaint.)
- **It runs as the owner.** An isolated run executes with full owner privileges and the owner toolset -- it can reach owner-only tools like `oc_cron`, `gateway`, and `oc_nodes`. That is fine for trusted automation, but it makes any untrusted text the task ingests (webhook bodies, scraped pages, inbox content) a *privileged* injection surface -- see External content safety.
- **Shell elevation follows the job's owner, and a level is availability, not a request.** A scheduled run resolves elevated `exec` through the one resolver every entry point shares, against the identity that owns the task: the sender stamped on the job at creation, else the direct peer in its session key. So a task created in a channel DM gets exactly what that person gets in chat. A task created in the dashboard has a webchat identity with no sender, so it resolves only where `tools.elevated.allowFrom.webchat` carries `*` (the shipped default) or names that client. A task created in a group or channel room has no owner at all and stays unelevated. The level the owner resolves at is carried as availability: only `full` -- auto-approve, from `agents.defaults.elevatedDefault` or the agent's own -- runs a command unprompted, so it is the setting for a task that needs host shell access. `on` and `ask` mean "ask first", and a scheduled run has nobody to answer the approval that asking raises, so a command that explicitly requests elevation runs only where it is already allow-listed, and is otherwise refused by name (which gate, and the keys that make it runnable) rather than stalling on a card. `payload.elevated` takes `"inherit"` (the default) or `"off"`, and `"off"` stops the run resolving elevation at all; an unknown value is refused by name. There is no value that grants more than the owner already has.

## Pinning a model (and clearing the pin)

An `agentTurn` payload can pin a specific model via `payload.model` (and a thinking level via `payload.thinking`). That pin comes first, as does a pin on the job's own session. With none, a job aimed at a chat runs on the chat's pin (the operator's own pick for that chat), and otherwise on its agent's routing: a rule for scheduled jobs (Advanced Routing's Scheduled jobs, `scope=cron`), then the agent's own models, then the Default order -- which is what you want for most maintenance tasks. `subagents.model` no longer chooses a job's model (since 2026-11-16): it is for an agent's sub-agents, and a job that ignores a set one says so once in the log (`evt=job-subagents-model-ignored`). To give every scheduled job one model, ask the operator for a Scheduled jobs rule rather than pinning each job.

**Pin only when the task genuinely needs a specific model.** A pin freezes the model id into the job, and the two ways that bites are answered differently. A model this instance will not permit -- an id retired or renamed out of the catalogue, or one an allowlist excludes -- **fails the run by name**: it will never work, and substituting for it silently hides the stale pin for ever. A model that is merely unavailable at that moment falls down the fallback chain as usual, so a job does not die at three in the morning because one provider is down. `payload.thinking` reads the same way: a level nobody can read is refused by name. If you don't have a reason to pin, leave `model` unset so the task tracks the default. (`payload.fallbacks` -- an ordered list of backup models -- overrides the agent/global fallback chain for this one job and carries the same staleness caveat.)

**The pin governs the run, not the session.** For a job that fires into an existing session (`sessionTarget` `current` or a named session), `payload.model` outranks the model that session is pinned to, on every fire -- the job is a spawn event the operator configured, so it reasserts itself when somebody repins the chat. It applies to that run alone and leaves the session's own pin untouched, so whoever uses that chat keeps the model they chose.

### Update is a merge -- omitting a field leaves it unchanged

`action="update"` applies the patch field by field: a field you omit is left as-is, a field you set is changed. To **clear** the model or thinking pin, pass an explicit `null` (it is the unset sentinel for these two fields):

```jsonc
// Clears the model pin so the task tracks the gateway/agent default again
{ "action": "update", "id": "…", "patch": { "payload": { "model": null } } }
```

`thinking` clears the same way (`"thinking": null`). For the other `agentTurn` fields, update can set or change but not unset; to drop those, recreate the job.

## How run status and delivery status are reported

These are **two independent axes**, both persisted to the job state and to each run-log row:

- **Run status** (`ok` / `error` / `skipped`) -- did the agent turn complete the scheduled task. The runner tells the agent to start its final response with `TASK FAILED: <brief reason>` when any required outcome remains incomplete; that declaration records an `error` and activates normal failure handling even though the model turn itself ended normally.
- **Delivery status** (`delivered` / `not-delivered` / `unknown` / `not-requested`) -- did that output reach its target.

**An optional step must never be able to fail the task.** When a task gains an experimental, observability or nice-to-have step, the prompt says in so many words that the step is not a required outcome and names its fallback: "if `<feature>` does not complete, record `<feature>: unavailable` and carry on". Without that, a trial bolted on with "declare `TASK FAILED` if it does not complete" turns a broken experiment into a broken task and the primary deliverable stops arriving. The marker is for a required outcome left incomplete, never for an intermediate error the run recovered from.

A run whose agent succeeded but whose message did not land is `status: "ok"` + `deliveryStatus: "not-delivered"` -- a delivery miss does not fail the generation, and `deliveryError` carries the detail. The one exception is a delivery-**target** failure (the output had nowhere valid to go -- see the `announce` rule above): that is `status: "error"` with `errorKind: "delivery-target"`, because there was no destination at all. Use this distinction when reading run history (`oc_cron action:"runs"`, which filters by `status` and `deliveryStatus`) before telling a user a task "failed".

One more invisible case: a run that starts **more than ~3 hours after its scheduled time** (after downtime or a backlog) still runs the agent turn and bills it, then deliberately drops the delivery as stale -- `status: "ok"`, `deliveryStatus: "not-delivered"`, only a log line and no `deliveryError`. When a message goes missing after an outage, check `deliveryStatus` in run history, not just `status`.

A job that fails **every** fire with a timeout (`durationMs` pinned at ~`timeoutSeconds`, `deliveryStatus: unknown`) while its agent actually produces a reply within seconds is not a slow task -- it is a finaliser wedged waiting on a subagent descendant left over from an earlier run. The runtime scopes each run's descendant wait to descendants that run spawned, and reaps stale never-ended records, so this should not recur; if a job is stuck this way, inspect its descendants with `oc_subagent_runs(requesterSessionKey: "agent:<agentId>:cron:<jobId>")` and look for an `ended: false` record flagged `likelyStuck`.

## Failure alerts

**A task that breaks tells its owner with nothing configured.** The runtime decides on the run's recorded outcome -- failed, timed out at its ceiling, or a delivery that was tried and did not land (a delivery the runtime dropped on purpose, such as a catch-up run more than three hours late, is not a failure) -- and says so in the chat the task is bound to, else the agent's main chat, naming the task, the outcome, the failure count and where to look; it carries no text the run produced. The cadence is per **incident**: one opens at the first failure and closes only after three clean runs in a row, the owner hears about the 1st, 2nd, 4th, 8th failure inside it, a cancelled run changes nothing, and one line says it recovered when the incident closes. `failureAlert: false` is how an owner turns that off. Because the notice never touches the task's delivery target, a task whose only route out is broken still reports it.

`failureAlert` sends a notification after N consecutive run errors (`after`), throttled by `cooldownMs`. Its `channel` / `to` / `mode` / `accountId` can target an ops channel distinct from the job's normal delivery -- alerts to ops, results to the user. (`delivery.failureDestination` is the per-job equivalent for routing just the alert.) Best-effort jobs (`delivery.bestEffort: true`) raise no `failureAlert`. Their owner is still told when the **run** fails, and never when a best-effort **delivery** could not be made -- that is what the flag asks for.

## One-shot tasks and reminders

For a single timed action, use schedule kind `"at"` with `deleteAfterRun: true` so the job removes itself **after a successful fire** (the **One-shot reminder** preset does this). On a *transient* error it retries with backoff first, unless the run has already used any tool beyond a few read-only ones or started a command-line model; then any error stops it, and its owner is told unless `failureAlert` is `false`. On a permanent failure it is disabled but left in the list, not deleted -- so a failed one-shot can linger until you remove it.

- **Timezone lives inside the `at` value, not `schedule.tz`.** An `at` schedule has no `tz` field (`schedule.tz` is silently ignored for `at`), and a bare datetime with no offset is read as **UTC** -- `"2026-06-22T15:00:00"` fires at 3pm UTC, and a bare date `"2026-06-22"` fires at midnight UTC. For "remind me at 3pm", confirm the operator's zone and bake an explicit offset into the value (`"2026-06-22T15:00:00+01:00"` for London) or convert their wall-clock time to UTC yourself before saving.
- **A past `at` is rejected, not silently fired.** The runtime validates the instant: an `at` more than ~1 minute in the past is refused at creation with `schedule.at is in the past: <when> ... Current time: <now>` (and one more than 10 years ahead is refused as "too far in the future"). So a timezone slip that lands the time in the past surfaces as a clear error rather than a silent misfire -- but it also means a literal "remind me at 3pm" created at 3:05pm is rejected; when the operator's time has already passed today, compute the *next* occurrence (tomorrow's 3pm) yourself.
- **An isolated `at` with no `delivery` defaults to `announce`.** A one-shot built as `isolated` + `agentTurn` with no `delivery` set gets `delivery.mode: "announce"` filled in, so on a multi-channel runtime it fails the run with `errorKind: "delivery-target"` for want of a channel. Decide the destination explicitly: `delivery: { mode: "none" }` if it should just run, `main` + `systemEvent` to nudge the chat, or pin `delivery.channel` + `delivery.to` to message someone.
- **`contextMessages` (0-10, default 0)** folds that many recent chat messages into a `systemEvent` reminder's text (and `systemEvent` only runs on `main`), so a later "remind me about the thing" still makes sense out of context.

## External content safety

`payload.allowUnsafeExternalContent` runs the task prompt without the untrusted-content security wrapper. Leave it off for ordinary tasks -- it exists for trusted hook pipelines, not general reminders, and enabling it on a job that ingests external text opens a prompt-injection path. And because an isolated run is owner-privileged (see "What an isolated run actually gets"), that path can reach owner tools (`oc_cron`, `gateway`, `oc_nodes`) -- so never set this on a job that reads content you do not control, and keep the wrapper on for anything touching external text.

## Wake vs scheduled task

`oc_cron action:"wake"` is **not** a job -- it sends a one-off nudge to the main agent, either `now` or at the next Sentry pass. The `wakeMode` value for the latter is `next-sentry`; the only accepted values are `now` and `next-sentry` (the old `next-heartbeat` is no longer accepted). Reach for it to prompt the agent immediately; use a scheduled job for anything recurring or future-dated.

## Presets

Starting points -- always validate delivery before saving:

- **Morning briefing**, **Nightly report**, **Weekly digest** default to `announce` -- ensure `delivery.channel` is set.
- **Periodic health check** and **One-shot reminder** default to `none` delivery -- no channel needed.

## Before saving

1. Schedule is valid and in the intended zone: an `at` resolves to a **future** instant with its timezone baked into the value (a bare `at` is UTC; `schedule.tz` is ignored for `at`, and the runtime rejects an `at` more than ~1 min in the past or more than 10 years ahead); `every` has interval > 0; `cron` has a valid expression; one task's clock times are one `times` job, with a rule for each set of days; and a wall-clock `cron` or `times` has `schedule.tz` set to the operator's zone (a tz-less schedule uses the runtime's zone).
2. **Recurring task:** the operator has been warned about the running cost, the interval is as long as the goal allows (not minute-level without a stated reason), and a `failureAlert` is set.
3. **Destination and runner are pinned:** which agent runs it, and which channel + recipient (or `none`) receives the output.
4. `announce`: `delivery.channel` is set (or the runtime has one channel, or `bestEffort` is on).
5. `webhook`: `delivery.to` is a valid http(s) URL.
6. `systemEvent` is paired with `sessionTarget: "main"`.
7. Removing a model/thinking pin: pass an explicit `payload.model: null` (or `payload.thinking: null`) -- omitting the field leaves it unchanged.
