---
created: 2026-05-14
updated: 2026-09-06
---

# Runtime v4

## September 2026 restart recovery

Boot rehydration runs after the boot window and derives resumability from durable
open waits, asks, and live children. A run with no outstanding durable work is
marked interrupted rather than replaying a consumed wake without request scope.
Absolute deadlines are re-derived from wall-clock time after restart.

Repeated resumes without progress are capped from the durable event log and
quarantined terminally. Progress includes consuming an ask; a still-open ask is
not loop evidence. External wakes intentionally reset the streak, and unbounded
ask extension remains a separately governed hazard.

Runtime v4 is the current Flowdown execution model. It runs artifacts in trigger and resume invocations, uses `rt.await` for suspension, and routes human mediation through pending asks owned by a session.

## Human Mediation

Pattern A injects pending asks into an existing session. Pattern B/C spawn a fresh mediator subagent and use that new session key as the ask owner. The downstream machinery is the same: prompt injection, mediator tools, scope checks, dispatcher resume, and correlation-id matching all key on `mediatorSessionKey`.

Mediator tools such as `complete_ask`, `fail_ask`, `touch`, and `extend` are plugin tools for the owning LLM session. Artifacts do not call them.

## Artifact Contract

Compiled artifacts must:

- Dispatch on `rt.reason === "trigger"` and `rt.reason === "resume"`.
- Handle `ask.completed`, `ask.timeout`, and `ask.failed`.
- Store resume cursors under `__rt.*`.
- Call `rt.await` to suspend, then exit 0.
- Call `rt.result` only as a terminal action.
- Use `target.kind: "operator"` for production operator routing.
- Use smoke-only mediator session overrides only in test paths.
- Honour runtime-configured agent timeouts; do not assume a hardcoded 30s cap.
- Read `callAgentJson` results from `.data`, not `.value`.
- Never call `rt.result` after registering a human await. That terminates the run instead of suspending it.
- On resume, re-mark the run as running/suspended as appropriate before continuing a spawned artifact.

`flow.runs.start` can run a hand-written artifact by passing an explicit artifact command, which gives the artifact the normal grants, bridge endpoint, and runtime environment without adding a dev-only RPC.

## Compiler Stack

The v3 to v4 migration replaced blocking CLI-style templates with v4 templates, smoke tape replay, config-driven bindings, shared helpers, and a `flow_build` plugin tool wrapping the gateway build logic.

Per-kind compiler skills are named `flowdown-compiler-<kind>`. `flowdown-compiler-node` ships today. The agent id `flowdown-compiler` remains the worker agent name.

Flow runs and triggers now have agent-facing toolsets. `flow-runs` is the debug and run-management surface; `flow-triggers` lets agents list, create, update, delete, and test-fire trigger registrations without relying on hidden UI-only RPCs.

## Production Readiness Notes

Real deployment found API-shape gaps that unit tests did not catch: strict agent config shape, plugin API limits, runtime grants, local HTTP bridge registration, event publication, exit-0 suspension semantics, and per-turn mediator tool attachment. Unit tests remain necessary, but a live deploy probe is required before declaring a runtime layer shipped.

State-machine and human-ask flows need live resume tests, not just acceptance smoke. Reply parsing, race resolution, chained asks, and pending ask ownership can all pass compile-time checks while stranding the run in production.

## History

- 2026-05-14: Pattern A, Pattern B/C, contacts resolution, v4 SDK and CLI verb mappings, smoke/unit coverage, and compiler-template migration shipped.
- 2026-05-15: Full v4 compile chain completed for the reference templates after `flow_build` and role-kernel fixes. Real production-mode flow firing remained the next proof step at that point.
- 2026-05-16: Added agent toolsets for flow runs and flow triggers, plus the v1 to v4 migration update guide.
- 2026-05-22: Runtime timeout, `callAgentJson.data`, and await-vs-result invariants were confirmed during live Flowdown debugging.
- 2026-05-23: v6 state-machine resume defects showed natural-language reply parsing and race resolution need live E2E coverage.
- 2026-05-24: Chained ask resume fixed the requirement to restore run lifecycle state during spawned-artifact resume.

## Held wakes and registration ownership

A matched wake is queued against the run when the artifact that registered its wait is still alive. Once every blocking process exits, queued wakes are delivered before open-wait settlement; terminal runs drop them, and one process exit cannot settle while another remains live. Marking the wait terminal and then discarding it strands the run.

Clearing a compile-stage reservation also retires its worker and rolls the task back. Refusals distinguish unreserved, stale, and wrong-caller state, while skills distinguish input refresh (worker retained) from job-run resume (no worker retained).

Six `flow.runtime.*` methods still have split ownership: v3 registers first for the gateway WebSocket registry, while v4 silently wins the local artifact bridge. Consolidation remains open and must preserve v3 capability/error-healing semantics plus v4 completion behavior on both surfaces after callers and grants are enumerated. This is method-registration drift, not proof of plugin double evaluation. See an internal note.
