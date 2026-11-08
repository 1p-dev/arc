---
name: flowdown-invoke
description: "Start, run, kick off or fire an existing Flowdown flow: flow_describe for the call signature, typed input built from what the operator asked in words, flow_runs_start to invoke, flow_runs_events to poll. Load whenever they say run my refund flow, start the scheduler, kick off the campaign, fire the daily review. Guessing the input shape from the trigger declaration is the usual silent no-op."
color: indigo
emoji: "▶️"
metadata:
  player-one:
    emoji: "▶️"
    summary: "Running an existing saved flow on request (run, start, kick off, fire or launch the refund flow, the scheduler, the daily review): find it by name or description, flow_describe to check it can be started directly and read its inputs, build the typed input from what the operator said (a form card for missing values), flow_runs_start, then poll flow_runs_get until it ends and report the result in plain words. Not for compiling (flowdown-compile), authoring (flowdown) or debugging a failed run (flowdown-tools)."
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

### Step 1 — The tools you'll need (BLOCKING)

The `flow-runs` toolset -- it gives you `flow_describe`,
`flow_runs_start`, `flow_runs_get`, `flow_runs_events`,
`flow_runs_list`, and `flow_runs_tree`.

### Step 2 — Resolve workspace + flow name

If the operator named the flow explicitly, use that. If they described it ("the scheduler", "my refund flow"), find it with `context_search` first, with a brief that asks for the saved flow:

```
context_search({
  brief: "The operator wants to run the flow they call \"<their description>\". I need that saved flow's name to describe and start it.",
  query: "<operator's description>"
})
```

A `flow` row's identifier is `<flow name> ws:<workspace id>`: the `flowName` and `workspaceId` that `flow_describe` takes. When the operator named the flow instead, resolve the workspace id via `workspace_list({})`: use the real UUID, never a placeholder.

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
- If the operator didn't and there's no default: ask with a `form` card. ONE question per missing required field, plain English.

For each optional field: include it if the operator's request
implied a non-default value; otherwise omit it.

Don't ask the operator for fields the schema doesn't declare. Don't
invent fields the schema doesn't have. The schema is the contract.

### Step 5 — Call the flow (BLOCKING)

```
flow_runs_start({ workspaceId, flowName, input })
```

The runtime validates `input` against `entryPoint.inputSchema`
before spawning. Possible errors:

- `not_direct_callable` — you skipped Step 3 or ignored
  `directCallable: false`. The flow has no `## Entry Point`. Read
  the error message's `howToInvoke` pointer and tell the operator.
- `invalid_input` — your input doesn't match the schema. The
  message includes field-level details. Fix and retry. Do NOT fall
  back to explicit `artifact:` to bypass validation.

Returns `{ run: { id, flowName, status, ... } }`. Capture `run.id`
for status polling.

### Step 6 — WAIT for the run to terminate, then surface the structured result

This step is non-negotiable. The operator asked you to start
something. They will see ONLY what you tell them. If you "started
it" and then walk away, a run that fails or exits "missing input"
30 seconds later produces total silence — the worst UX failure
mode in the platform. Wait, then report.

**Wait pattern: poll `flow_runs_get` until terminal status.**

```
flow_runs_get({ runId })
// → { run: { status: "active" | "completed" | "failed" | "cancelled" | "suspended", ... } }
```

Poll every 2–4 seconds until `status` is one of `completed`,
`failed`, `cancelled`. `suspended` means the run is waiting on an
ask/await — that's NOT terminal; keep polling (the runtime will
flip it back to `active` when the wait resolves) and tell the
operator what it's waiting for via `flow_runs_get`'s `waitState`
field ("waiting for replies from invitees" / "waiting for operator
approval"). Don't burn 50 polls in 5 seconds — 2–4s spacing is
plenty.

If the run is taking more than ~3 minutes with no progress and the
operator is waiting, surface that proactively ("still running,
been 3 min, last step: ..."). Don't go silent.

**Surface the structured exit.** Every artifact under the new
contract (see `flowdown-compiler-artifact` § "HARD CONTRACT")
exits with a structured `flow_runs.output`. Read it. Map it to
plain English:

| `output.ok` | `output.code` | Surface to operator |
|---|---|---|
| `true` | — | *"Done — \<summary of `output.data`\>."* |
| `false` | `missing_input` | *"Couldn't start: I need \<output.missing.join(', ')\> first. Can you give me those?"* |
| `false` | `blocked` | *"Blocked on \<output.reason\>."* |
| `false` | other | *"Failed: \<output.message\>."* |
| `false` | (no code) | *"Failed: \<output.message ?? 'unknown error'\>"* — fall-through |

`status: "failed"` with no `output` means the artifact crashed
uncaught; check `terminalReason` and `flow_runs_events` for the
error payload, surface the stack-relevant line.

`status: "cancelled"` → *"Stopped: \<terminalReason\>."*

Never tell the operator "started, waiting" and then never come
back. If you literally cannot wait (e.g. context exhausted),
surface that explicitly: *"Started run `00mp…`; I can't watch it
to completion in this conversation — check `/manage/flows/\<runId\>`
in a few minutes."*

## What this skill is NOT

- Not for trigger-only flows (use the trigger provider's normal
  fire mechanism — webhook URL, cron schedule, channel message).
- Not for hand-written / ad-hoc artifacts (those bypass the build
  registry; pass an explicit `artifact: {command, args, cwd}` to
  `flow_runs_start` instead).
- Not for compiling (use `flowdown-compile`).
- Not for authoring (use `flowdown`).
