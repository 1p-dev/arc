# Flow: conductor

> The step-coordination backbone. The driving agent does the work of each step in its
> own session; this flow owns the durable control loop + position. It injects one step
> at a time into the driver's session, awaits the driver's report, and resolves the next
> step. It never does a step itself — it keeps the agent on rails and in sync.

## Shape

`llm-stepped`

## What This Process Needs

- The driver's session, so each step can be injected and the report awaited.
- The flow's parsed steps, passed in at spawn (the gateway parses the FLOW.md once).

## Entry Point

Spawned by `flow_runs_start` for an `llm-stepped` flow with:

- `driverSessionKey` — the session that does the work.
- `flowName` — the flow being walked.
- `steps` — the parsed `FlowStep[]` (gateway pre-parses; the artifact vendors only the
  stepping logic via `flowdown-runtime/stepper`, not the parser).
- `inputs` — the flow inputs.

The driver reports each step via `flow_step` (`complete` / `branch` / `fail` / `return`
/ `stop`, or `whereami` to re-show the current step), which completes the conductor's
await and resumes it onto the next step.

## Notes

This is the Phase 2 spawned backbone for the llm-stepped shape (Option A — see
`private-repo/1p/plans/flowdown-v6/sections/07-conductor.md`). It is the step-coordination twin of the concierge
backbone (which coordinates a conversation). Soft escalation: the driver does ASK
OPERATOR / RUN JOB / RUN FLOW inline; only a durable timer (delayed RETRY, standalone
WAIT) escalates to the state-machine shape.
