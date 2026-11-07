---
name: watchers
description: "Set up a watcher or trigger without a flow: watch a file and say when it changes, poll an API and notify when a value changes, or take an inbound webhook and message someone. Read before arming any watch, poll or notify-on-event. Covers the one-shot file watcher, the durable poll watcher, change detection, self-disable and the pre-flight notify self-test. Triggers: watch this file, tell me when it changes, poll an API, alert me when, ping me if."
metadata:
  player-one:
    emoji: "👁️"
    always: false
    summary: "Arming a watcher or trigger without a flow: watch a file, poll an API for a change, or take an inbound webhook and message someone, with a notify self-test first. For event or condition requests; clock-based reminders are `cron-scheduling`, a POST-in URL for a service is `webhooks`."
disable-model-invocation: true
---

# Watchers & triggers

Read this whenever you set up something that **fires when an event or condition happens** -- a file changes, an API value moves, an external system POSTs in -- as opposed to something that fires on a clock. Time-based reminders and schedules are `cron-scheduling`; the lane choice (event vs precise-time vs ambient) is made in `schedule-router`. This skill is the contract for the event/condition lane once you are here.

To users, call it a **watcher** ("I'll keep an eye on that file and message you when it changes"), never "inotify job" or "poll cron".

A watcher is built from two halves: **detect** (notice the event/condition) and **notify** (tell the user). The whole class of bugs here is the notify half failing silently -- a wrong flag, a stale token, a watcher that dies on restart -- so the watcher looks armed and never fires. The rules below exist to make that failure loud.

## Always run the notify self-test before arming

Before you background anything, send the notification **once in the foreground** and assert it succeeded. A backgrounded watcher's errors go to a log nobody reads; a bad recipient or flag then fails silently forever. The self-test is also the "armed" confirmation the user sees.

```bash
1p message send --channel telegram -t <chat_id> -m "👁️ watcher armed: <what it watches>" \
  || { echo "notify self-test FAILED -- not arming"; exit 1; }
# only reach here if the notification actually went out -- now arm the watcher
```

**The recipient flag is `-t` / `--target`.** This is the canonical flag on `1p message send`; `--to` is accepted as an alias (it is the flag `cron edit` uses), but write `-t`. Mixing them up (`--to` on `message send`) used to fail outright -- that was the original #108 footgun.

## Shape 1 -- instant file watcher (ephemeral)

For "tell me the moment this file changes", use a one-shot `inotifywait` (on the host at `/usr/bin/inotifywait`). Drop `-m` so it fires once and exits -- a watcher should fire and stop, not stay monitoring.

```bash
# self-test first (see above), then:
STATE_DIR="${PLAYER_ONE_STATE_DIR:-$HOME/.1p}"   # the State dir from your system prompt
nohup sh -c '
  inotifywait -e close_write,delete,modify,moved_to "<path>" &&
  1p message send --channel telegram -t <chat_id> -m "<path> changed"
' >> "$STATE_DIR/watch-<name>.log" 2>&1 &
echo "$!" > "$STATE_DIR/watch-<name>.pid"   # recoverable PID, not a discarded $!
```

- **Events that matter:** `close_write` (file written and closed -- the usual "it changed"), `delete`, `modify`, `moved_to` (atomic-rename saves, which many editors do, land as `moved_to`, not `modify`). Watch a directory for new files with `moved_to,create`.
- **It does not survive a restart.** A `nohup` process lives in ephemeral space -- only the State directory and `~/.1p` persist across an image roll; the rest of home, `/tmp`, and running processes do not. So this shape is for "watch until the next event or the next restart, whichever comes first". If it must survive restarts, use Shape 2.
- **Log and PID to the State directory,** not `/tmp` -- so you can find and kill the watcher later (`kill "$(cat "$STATE_DIR/watch-<name>.pid")"`) instead of orphaning it and spawning a second, double-firing copy on the next run. Resolve the State dir from your system prompt rather than hardcoding `~/.1p`: it is a separate mount on k8s tenants, and a sandboxed agent's home is not the runtime's home.

## Shape 2 -- durable poll watcher (survives restarts)

For "watch this until the condition is met" or anything that must outlive a restart, use a **recurring isolated scheduled task** (`cron-scheduling`) whose prompt re-checks and then stops itself. Read `cron-scheduling` for the cost/interval/delivery rules -- a poll is a recurring task and bills every fire, so keep the interval as long as the goal allows and **prefer a webhook/push if the source offers one** (a poll is the fallback for sources that cannot push).

The job's prompt does three things each fire: re-check, deliver only on change, and disable itself once the condition is permanently met. Two `oc_cron` actions make a poll work without hardcoding the job's own id -- both resolve the **calling** job from its run context:

- **`oc_cron action:"disable-self"`** -- turns the current job off. Use it the moment the watched condition is met so the task stops spending. (A recurring task is otherwise never auto-disabled; it just backs off and keeps firing -- see `cron-scheduling`.)
- **`oc_cron action:"watch-state"`** with `{ value: "<current observed value>" }` -- compares the current value against the previous run's and records the new one (it stores only a hash, never the raw value; an empty value is a valid observation). It returns `{ changed, firstObservation, ... }`. **This is how a stateless isolated run detects a *change*:** without it, every fire looks new and re-announces. The **first** ever call returns `changed: true` AND `firstObservation: true` -- that is the baseline being recorded, not a real change, so do not notify on it. Pass an optional `key` if the job watches more than one thing, and `update: false` to peek without recording.

So the poll prompt pattern is: **fetch the value -> `watch-state(value)` -> notify the user only if `changed` is true AND `firstObservation` is false -> if the condition is now permanently satisfied, `disable-self`; otherwise exit quietly.** (On the very first run, `firstObservation` is true: record the baseline silently, do not alert.) Deliver via the task's own `announce` delivery (see `cron-scheduling`), or `message send -t -m` inside the run.

A shell command inside a scheduled run can also read **`$PLAYER_ONE_CRON_JOB_ID`** (injected into the run's exec environment) -- so a shell-driven poll can self-disable with `1p cron edit "$PLAYER_ONE_CRON_JOB_ID" --disable`. Prefer the `disable-self` action when the agent is doing the checking; the env var is for watchers written as raw shell.

## Triggers -- inbound webhooks (no flow needed)

"Can something POST to us and trigger a notification?" Yes, and it does **not** require a flow. The runtime exposes `/hooks/*` (see the webhook automation docs), and a mapping (`hooks.mappings`) binds a stable inbound name to one of three actions:

- **`notify`** -- the lightweight relay: render a message from the POST body and deliver it straight to a channel, **no agent turn**. This is the "POST here, message me" binding. The mapping carries `channel` + `to` (+ optional `accountId`) and a `messageTemplate` (or `textTemplate`) with `{{payload.field}}` placeholders; the runtime resolves the target and sends it. Use this when the payload is already a message and needs no reasoning -- it is far cheaper than spinning up an agent. The POST gets a real delivery verdict back (`200` only if it actually sent).
- **`agent`** (`POST /hooks/agent` or a mapping) -- run one isolated agent turn on the posted content and deliver the result (`deliver` + `channel` + `to`). Use when the inbound payload needs reasoning before it is worth a message.
- **`wake`** (`POST /hooks/wake` or a mapping) -- drop a system event into the main session, optionally waking it now.

All are token-authed (`Authorization: Bearer` or `X-Player-One-Token`), POST-only, and reject the token in the query string. Mappings dedupe on `Idempotency-Key`, so a retried POST will not double-send. Flowdown's `/webhooks/{name}` is the *flow*-coupled inbound path -- only reach for it when a compiled flow should run; for "POST here, message me", a `notify` mapping is the answer. Outbound (we POST to someone else when a task finishes) is a scheduled task with `delivery.mode:"webhook"` -- see `cron-scheduling`; that POST is SSRF-guarded.

## Not this

The platform runs internal filesystem watchers (workspace, skills refresh, config reload). Those are runtime plumbing, not a user surface -- never reach for them to build a user's watcher, and do not confuse them with this.

## Pointers

- Scheduled-task mechanics (cost, intervals, delivery, session targets) -> `cron-scheduling`.
- Which lane a deferred/recurring request belongs on -> `schedule-router`.
- Watching blogs / RSS / Atom feeds specifically -> `blogwatcher` (a purpose-built CLI; better than a hand-rolled poll for feeds).
- A Flowdown trigger that will not fire / fires too often -> `trigger-debugging`.
- Sending the notification (channels, recipient formats) -> the `1p message` CLI (`message send --channel <c> -t <recipient>`).
