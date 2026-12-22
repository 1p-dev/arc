---
created: 2026-05-16
updated: 2026-05-24
---
# Flowdown Compiler Hardening

Flowdown compilation moved from "document the expected behaviour" to hard gates enforced by skills, lint rules, and coordinator handoffs.

## Current Invariants

- Small edits may reuse an existing compile job only when the agent explicitly names the target job and the change is scoped to the same flow. Fresh compile jobs remain the default for new work.
- Compiler pre-flight must verify that required files, provider bindings, script references, and stage inputs exist before a worker starts the expensive compile path.
- Chat-side compile pre-flight must be a strict numbered checklist, not narrative advice. Each step blocks the next until it is complete.
- Logging is part of the artifact contract. Generated helpers and scripts must emit enough structured progress for the run detail UI and compiler acceptance review to explain what happened.
- Coordinator-to-worker handoffs are hard gates. A worker cannot proceed on a narrative "please remember this" instruction when the required skill, source, binding, or capability gate is missing.
- Agent output sanitisation is mandatory for skill-bound `callAgentText` sites. Prompts can request a shape, but code must still normalise or reject malformed output.
- Tool-call success is not evidence that all context was read. Large tool results, skill bodies, and files can be truncated before the agent sees them; compile procedures need bounded coverage contracts and explicit read ledgers.
- Compile workers must run the smoke path and assert observable state before calling `flow_build`. A build from plausible source code is not enough.
- A compile worker must never call `flow_build` with placeholder names, schemas, or bindings. Placeholder values are a hard compile failure, not something validation should discover later.
- When a `FLOW.md` describes coordinator behaviour, the compiler prompt must force runtime delegation rather than generating state-recorder artifacts.
- The compile job should load `job-coordinator` as a base behaviour and layer compile-specific instructions on top. Replacing the base loses lifecycle obligations.
- Build registration must go through the main `flow_build` path. Worker-side or alternate-tool registration paths have been unreliable in live probes.
- Reference flows are fixtures, not prose examples. Keep them lint-clean and use them to prove each runtime shape: schedule, human ask, injected reply, contact list, state machine, and agent call.
- Skills should document the platform surface and contract, not re-teach general coding. First-principle skill authoring keeps compile prompts small enough to be followed.

## Lint Rules And Static Checks

- R2 validates skill references.
- R6 validates `RUN JOB` agent references.
- R7 resolves backticked `tool:`, `channel:`, and `service:` references through hand-maintained catalogues.
- Y7 enforces the structured-reference backtick convention.
- `flowdown_scan_scripts` performs deterministic helper-script checks alongside LLM review.

## Skill Shape

The compiler skill split into a router plus focused sub-skills. Runtime and channel/service guidance should live near the moment of use, not only in the force-loaded entry skill. The linter prompt is itself a skill so the same instructions can be reused by agents and deterministic checks.

## History

- 2026-05-16: Added compile-job reuse rules, strict-plan multi-fix chain, pre-flight/logging contracts, compiler skill router split, K2 skill preamble, R2/R6/R7/Y7 checks, and the script scanner.
- 2026-05-17: Made output sanitisation mandatory for skill-bound agent calls.
- 2026-05-18: Made compile-pipeline handoffs hard gates rather than narrative guidance.
- 2026-05-20: Reworked chat-side compile pre-flight into a strict 9-step gated checklist after narrative pre-flight was skipped in a live compile.
- 2026-05-20: E2E probes showed the chat brief could override the two-spawn flow, compile workers could fire placeholder `flow_build` calls, and a silent exit was actually a database binding error.
- 2026-05-21: Added strict coverage-contract thinking after the 8000-character tool-result cap hid missing skill and file coverage.
- 2026-05-21: Added the forcing-prompt rule for coordinator-shaped flows that otherwise compiled into state recorders.
- 2026-05-22: Live compile attempts showed claw-worker build registration was unreliable; main `flow_build` remained the dependable path.
- 2026-05-24: v6 lint-clean reference authoring and first-principle skill authoring became part of compiler hardening.
