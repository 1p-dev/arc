---
name: flowdown-invoke
description: Start / run / kick off / fire a Flowdown flow. Load this WHENEVER the operator asks to run an existing flow — "start the scheduler", "run my refund flow for ticket X", "kick off the campaign", "fire the daily review". Teaches the discover-then-call pattern: flow_describe to get the call signature, build typed input from the operator's natural-language request, flow_runs_start to invoke, flow_runs_events to poll. Stops the common failure of guessing input shape from the trigger declaration and getting silent no-ops.
color: indigo
emoji: "▶️"
metadata:
  openclaw:
    emoji: "▶️"
tier: core
tags: [flowdown, invoke, run, start, fire, kick-off, agent]
disable-model-invocation: true
---

# Flowdown Invoke — call a flow from an agent

Operator just asked you to start / run / kick off / fire a flow. The
flow exists; you just need to invoke it correctly with the right
arguments. This skill is the discover-then-call procedure.

## When to use this skill

- Operator: *"Start a group meeting scheduler for X invitees, Y date range"*
- Operator: *"Run the daily-support-email-review for support@..."*
- Operator: *"Kick off the refund flow for ticket 12345, £25"*

NOT for: compiling a new flow (use `flowdown-compile`), authoring a
new flow (use `flowdown`), debugging a failed run (use `flow_runs_get`
+ `flow_runs_events` directly).

## Path — strict order

### Step 1 — Load the tools you'll need (BLOCKING)

```
tools_load({ toolsets: ["flow-runs"] })
```

This gives you `flow_describe`, `flow_runs_start`, `flow_runs_get`,
`flow_runs_events`, `flow_runs_list`, `flow_runs_tree`.

### Step 2 — Resolve workspace + flow name

If the operator named the flow explicitly, use that. If they
described it ("the scheduler", "my refund flow"), `context_search`
the `flows` provider first to disambiguate:

```
context_search({ query: "<operator's description>", providers: { flows: 10 } })
```

Then resolve the workspace id via `workspace_list({})` — use the
real UUID, never a placeholder.

### Step 3 — Describe the flow (BLOCKING)

```
flow_describe({ workspaceId, flowName })
```

Returns `{ flow: { name, description, triggers, entryPoint?,
directCallable, howToInvoke } }`.

**Read `directCallable` FIRST. It is the gate.**

- **`directCallable: false`** — STOP. The flow is trigger-only; it
  CANNOT be started via `flow_runs_start` with input arguments.
  Calling `flow_runs_start` anyway will run the artifact in a
  meaningless state (no work done, looks "completed" but isn't).
  Read `howToInvoke` for what to actually do — usually fire its
  trigger (channel message, webhook POST, cron) or add a
  `## Entry Point` section to the FLOW.md and recompile. Tell the
  operator one of those options. Do NOT proceed to Step 4.
- **`directCallable: true`** — continue. `entryPoint.inputSchema`
  describes the required arguments. `entryPoint.exampleCall` (when
  present) shows a natural-language invocation the flow author
  wrote to teach you the shape.

### Step 4 — Build the input object from the operator's request

Translate the operator's natural-language request into a typed
input object matching `entryPoint.inputSchema`. Use the
`exampleCall` if present as a model — it shows the conversion from
prose to typed args.

For each required field:
- If the operator provided the value: use it.
- If the operator didn't but the schema has a `default`: skip it
  (the flow will apply the default).
- If the operator didn't and there's no default: ask via
  `user_prompt`. ONE question per missing required field, plain
  English.

For each optional field: include it if the operator's request
implied a non-default value; otherwise omit it.

Don't ask the operator for fields the schema doesn't declare. Don't
invent fields the schema doesn't have. The schema is the contract.

### Step 5 — Call the flow (BLOCKING)

```
flow_runs_start({ workspaceId, flowName, input })
```

The gateway validates `input` against `entryPoint.inputSchema`
before spawning. Possible errors:

- `not_direct_callable` — you skipped Step 3 or ignored
  `directCallable: false`. The flow has no `## Entry Point`. Read
  the error message's `howToInvoke` pointer and tell the operator.
- `invalid_input` — your input doesn't match the schema. The
  message includes field-level details. Fix and retry. Do NOT fall
  back to explicit `artifact:` to bypass validation.

Returns `{ run: { id, flowName, status, ... } }`. Capture `run.id`
for status polling.

### Step 6 — Tell the operator what happened, then poll

Plain-English summary first ("Started the scheduler for the Local
strategy call, run id `00mp...`"). Don't show raw JSON.

Watch the run:

```
flow_runs_events({ runId, limit: 50 })
```

For long-running flows, the run will suspend on an `rt.await` —
`flow_runs_get` shows `waitState` so you can tell the operator
"waiting for replies from invitees" / "waiting for operator
approval" / etc.

When the run completes, summarise the result in plain English.

## What this skill is NOT

- Not for trigger-only flows (use the trigger provider's normal
  fire mechanism — webhook URL, cron schedule, channel message).
- Not for hand-written / ad-hoc artifacts (those bypass the build
  registry; pass an explicit `artifact: {command, args, cwd}` to
  `flow_runs_start` instead).
- Not for compiling (use `flowdown-compile`).
- Not for authoring (use `flowdown`).
