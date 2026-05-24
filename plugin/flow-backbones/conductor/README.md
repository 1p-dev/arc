# Conductor backbone

The spawned runtime for the v6 **llm-stepped** shape (Phase 2, Option A). The driving
agent does each step's work in its own session; this backbone owns the **control loop**
and **durable position**, injecting one step at a time and resolving the next on the
driver's report. It is the step-coordination twin of the `concierge` backbone.

## Status

**Draft / dormant.** `artifact.mjs` is written + syntax-checked and uses the vendored
`flowdown-runtime/stepper` (parity-tested against the gateway copy). It is **not yet
wired** — nothing spawns it. The remaining wiring (the cutover), kept dormant so the
working *inline* llm-stepped path (`flow_step`, e2e 9/9) cannot regress:

1. Register a `conductorExecutor` in `plugin/src/flowShapeExecutor.ts`.
2. `flow_runs_start`: for `shape: llm-stepped`, parse the FLOW.md and spawn this
   backbone with `{ driverSessionKey, flowName, steps, inputs }` (gate behind opt-in
   until tested; otherwise keep returning `use_flow_step`).
   - **Instantiation is a clean reuse:** `instantiateAgentFlowArtifact({ workspaceId,
     flowName, flowPath, backbone: "conductor" })` already copies a named backbone's
     `artifact.mjs` into the flow dir + returns the artifact spec (it takes a `backbone`
     arg, default "concierge"). Then `vendorRuntimeIntoFlow` + `startArtifactRun` with
     the input above. `driverSessionKey` = the calling agent's sessionKey from the tool
     context. So the spawn side is small; the new bits are the gate + step 3.
3. `flow_step` (the tool): when `runId` is a conductor run, complete the conductor's
   pending ask (mark + publish `ask.completed`) instead of driving the in-memory loop.
4. Extend `flowdown-executor` + `llm-stepped-flow-router`: the start path becomes
   inject-driven (you receive an injected step rather than calling `flow_step start`).
5. Integration-test the spawn → inject → report → resume loop, then flip the cutover.

See `planning/flowdown-v6/conductor.md` for the full spec, the A/B decision, and the
control-loop wiring.

## How it runs

- `rt.reason "direct"` (start): persist position at step 0, inject step 0 into the
  driver session via a session-target `askHuman`, await its correlation, suspend.
- `rt.reason "resume"` (driver reported via `flow_step`): record the outcome,
  `resolveNextIndex` (honouring branch / STOP / RETURN / GOTO), then either `rt.result`
  (terminal) or inject the next step and suspend. Full on first reach, terse on a tight
  re-loop, full again when stale; `whereami` re-injects full.

Position is durable via `useState` (one run per spawned conductor).
