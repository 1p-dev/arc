---
name: trigger-debugging
description: How to diagnose Flowdown trigger problems -- subscription not firing, firing too often, probe failing, flow not starting. Covers common failure shapes, how to read the audit trail, how to test-fire in dry-run, and when to use the kill switch. Read this when a trigger is misbehaving.
metadata:
  openclaw:
    emoji: "\U0001F50D"
    always: false
disable-model-invocation: true
---

# Debugging Flowdown triggers

When a trigger isn't behaving as you expect -- not firing, firing
too often, firing but the flow isn't starting, etc. -- walk
through this list in order. Most of the time it's one of the first
three.

## 1. Is the subscription active?

```
gateway-call flowdown.triggers.list
```

Each subscription has `state: active | draft | disabled`. Only
`active` fires for real.

- **`draft`** -- the provider (or the flow author) explicitly
  asked for a pre-production review. Fires are dry-run only,
  recorded in the audit trail but the flow is not started.
  Promote with `flowdown.triggers.setState({id, state: "active"})`.
- **`disabled`** -- the kill switch was used or an operator
  explicitly paused it. Re-enable with the same call.
- **`active` but `fireCount` is 0 and `lastFiredAt` is null** --
  see step 2.

## 2. Is the primitive actually ticking?

For **cron**: `flowdown.triggers.list` reports `nextFireAt`. If
it's in the past or null, the scheduler didn't pick up the
subscription. Check gateway logs for `[triggers] [cron] watch
<sub-id>` at startup. Missing? The `## Trigger` JSON block
probably didn't parse. Run the linter:

```
gateway-call flowdown.lint '{"path": "flows/<flow-name>/FLOW.md"}'
```

Look for `T1` warnings.

For **poller**: `[triggers] [poller] watch <sub-id>` at startup
confirms registration. Per-tick failures log as `[triggers]
[poller] tick <sub-id> failed: <msg>`. Common ones:

- `HTTP <code> <statusText>` -- the target endpoint returned
  non-2xx. Credential expired, URL wrong, service down.
- `invalid JSONPath: ...` -- your `stateHash.expression` or
  `inputMapping.*` is malformed.
- `probe.url is required` -- the declaration is missing the URL
  field under `probe`.

## 3. Is the state-hash changing?

The most common "trigger doesn't fire" report turns out to be
"the state-hash never changes, so the poller has no reason to
fire". Check:

- Does the probe actually return different data between ticks?
  Hit the URL manually and compare the response.
- Does your `stateHash.expression` select fields that change?
  `$.orders[*].id` only fires when the set of order ids differs.
  If the API returns the same 10 orders every tick, you get no
  fires.
- Are you hashing over a volatile field you don't care about?
  `$` hashes the whole response -- including request ids,
  server timestamps, and pagination cursors that change every
  tick but don't mean anything. You'll get a fire on every
  tick. Narrow the expression.

Use the test-fire command to force one fire and see what the
flow receives:

```
gateway-call flowdown.triggers.testFire '{"id": "sub_<flow>:<idx>"}'
```

This bypasses the state-hash check and runs the probe + fires
the flow regardless of state. Compare what the flow gets to
what you expected.

## 4. Is the flow starting but failing immediately?

`flowdown.triggers.list` shows `lastRunId` for the subscription's
most recent fire. Look up that run:

```
gateway-call flowdown.getRun '{"runId": "<lastRunId>"}'
gateway-call flowdown.getRunEvents '{"runId": "<lastRunId>"}'
```

Common causes:

- Flow has a lint error that prevents dispatch. Re-lint.
- `## Inputs` mismatch between what the trigger sends and what
  the first step reads.
- The first step has an `ON ERROR` that catches the real failure
  and swallows it. Check for `step_failed` events.

## 5. Too many fires

A trigger that fires every tick is almost always a state-hash
problem (see step 3) or an interval set absurdly low. Intervals
below 10 seconds are clamped to 10 seconds automatically, but
that's still 360 fires an hour.

If you can't fix the state-hash, pause with
`flowdown.triggers.setState({id, state: "disabled"})` while you
figure it out. The kill switch (`flowdown.triggers.killAll`) is
for incidents, not one bad subscription.

## 6. Incident: everything is on fire

Use the kill switch:

```
gateway-call flowdown.triggers.killAll
```

This disables every subscription system-wide. Flows themselves
are intact. Investigate, fix the problematic subscription(s),
then re-enable individual ones with `setState(active)`. A full
gateway restart also re-bootstraps subscriptions at their
declared states.

## Reading the audit trail

Every fire -- successful or rejected -- leaves traces:

- `flowdown.triggers.list` shows per-subscription rollups
  (fireCount, lastFiredAt, lastRunId, lastError).
- Gateway logs under `[triggers]` prefix show every
  registration, tick, fire, and failure.
- For each successful fire, `lastRunId` points at a real flow
  run you can inspect via `flowdown.getRun` +
  `flowdown.getRunEvents`.
- Rejected fires (`fire failed sub=<id>: <reason>`) stay in the
  logs but do not produce a run.

## Gateway log patterns cheat sheet

```
[triggers] bootstrap done: registered=N cronScheduled=N pollerScheduled=N errors=N
    -- startup summary. `errors` includes parse errors per flow.

[triggers] [cron] watch <sub> -> next at <ISO> (<ms>)
[triggers] [cron] fire <sub> failed: <msg>
[triggers] [cron] cancelled <sub>

[triggers] [poller] watch <sub> interval=<ms> url=<url>
[triggers] [poller] tick <sub> failed: <msg>
[triggers] [poller] cancelled <sub>

[triggers] fire failed sub=<id> flow=<name>: <msg>
    -- the registry's fire callback rejected. Flow name or
       workspace is probably invalid.
```

## When to ask for help

- You've checked steps 1-3 and the state-hash really does change
  but the fire still doesn't happen -> something in the
  scheduler is broken. Escalate.
- You see subscriptions for flows that don't exist on disk ->
  bootstrap didn't clean up. Restart the gateway; if they
  persist, escalate.
- The kill switch had no effect and fires keep happening ->
  there's a rogue timer outside the scheduler. Restart the
  gateway immediately.
