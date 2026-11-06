# Conductor backbone

The spawned runtime for the v6 **llm-stepped** shape (Phase 2, Option A). The driving
agent does each step's work in its own session; this backbone owns the **control loop**
and **durable position**, injecting one step at a time and resolving the next on the
driver's report. It is the step-coordination twin of the `concierge` backbone.

## Status

**Wired + proven live, behind an opt-in gate (2026-05-24).** `artifact.mjs` (Option A,
vendored `flowdown-runtime/stepper`, parity-tested) is spawned by `flow_runs_start` for
`shape: llm-stepped` when the caller opts in (`backbone:"conductor"` per call, or
`FLOWDOWN_CONDUCTOR_SPAWN=1`). The default is still the inline `flow_step` path, so the
working inline llm-stepped e2e (9/9) cannot regress. `flow_step` has a conductor mode (a
report on a spawned run completes the conductor's open ask → resume), and
`askHuman deliver:"inject"` delivers each step into the driver session. Live e2e
`evals/drivers/e2e-conductor-cutover.mjs` passes 7/7 (spawn → inject step 1 → flow_step complete
→ resume → step 2 → complete → result).

**Remaining to make it the default:** (a) autonomous-driver skill polish, so a driver
agent loaded with the llm-stepped / flowdown-executor skill calls `flow_step` per
injected step on its own; and (b) the default flip (drop the opt-in), which is an
operator call because it changes the default execution path. The plumbing is done and
proven; only the skill polish + the flip remain.

See `private-repo/1p/plans/flowdown-v6/sections/07-conductor.md` for the full spec, the A/B decision, the
control-loop wiring, and the live-cutover record.

## How it runs

- `rt.reason "direct"` (start): persist position at step 0, inject step 0 into the
  driver session via a session-target `askHuman`, await its correlation, suspend.
- `rt.reason "resume"` (driver reported via `flow_step`): record the outcome,
  `resolveNextIndex` (honouring branch / STOP / RETURN / GOTO), then either `rt.result`
  (terminal) or inject the next step and suspend. Full on first reach, terse on a tight
  re-loop, full again when stale; `whereami` re-injects full.

Position is durable via `useState` (one run per spawned conductor).
