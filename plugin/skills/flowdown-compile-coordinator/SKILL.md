---
name: flowdown-compile-coordinator
description: Coordinate a managed Flowdown compile job. Use only inside a coordinator run after flowdown-compile has created or rerun the compile job. Requires separate tasks for source preflight, compiler build, independent validation, build acceptance, and operator reporting.
color: indigo
emoji: "🧭"
vibe: Keeps Flowdown compilation as a controlled multi-task job with a hard verification gate.
metadata:
  openclaw:
    emoji: "🧭"
tier: core
tags: [flowdown, compile, coordinator, validation, builds]
disable-model-invocation: true
---

# Flowdown Compile Coordinator

Use this skill only inside the coordinator session for a Flowdown compile or recompile job.

The coordinator does not write the artifact. The coordinator designs the job plan, delegates build work, delegates validation, accepts only after validation passes, and reports the result.

Do the source/binding preflight and `plan.md` yourself in the coordinator
session. Do not create or delegate a generic "Setup & Plan" worker task, and do
not assign planning to `flowdown-compiler`. The first compiler-agent worker task
should be the actual compile/build stage after coordinator preflight is done.

## Load First

Read these before planning:

- `job-coordinator`
- `flowdown-tools`
- `flowdown-compiler-system`
- this job instruction
- the target `FLOW.md`

Load `user-prompt` only when required binding, provider, or secret values are missing.

## Required Plan

Write `plan.md` before spawning the compiler worker. It must contain these separate tasks:

1. `Source and binding preflight`
   - Confirm the exact workspace id, flow name, flow path, source hash, and lint status.
   - Check whether required binding/config documents exist.
   - Check for `compilation-notes.md` in the same directory as `FLOW.md`.
   - If notes exist, pass their path and relevant contents to the compiler and validator.
   - If notes are missing, record that this is the first compile or that no previous notes were found.
   - If production values are missing, ask through `user_prompt` typed fields before acceptance.
   - This is coordinator work. It is not a worker task unless the operator
     explicitly asks for a separate audit.

2. `Compile/build artifact`
   - Assign to `flowdown-compiler`.
   - The compiler agent force-loads `nano-flow-compiler`; tell it which stage this task is and require it to load `flowdown-compiler` and `flowdown-compiler-system`.
   - The compiler must produce source, config/schema, binding requirements, tests, compile report, build manifest, updated `compilation-notes.md`, and evidence.
   - The compiler must not accept, register, or start the build.

3. `Verify generated build`
   - Separate from the compile task.
   - Use `flowdown-compiler-validation`.
   - Prefer a different verifier agent if available.
   - If the coordinator verifies directly, record it as a separate task with separate evidence.

4. `Accept registered build`
   - Use `flowdown-build-acceptance`.
   - Run only after the validation task has passed.
   - Record the accepted build id and source/build traceability.

5. `Report run result`
   - Notify the operator with build id, validation summary, run instructions, remaining config/provider/trigger follow-up, and any limitations.

## Hard Gates

- Do not combine compile and verification in one task.
- Do not let the compiler task self-accept.
- Do not call acceptance methods before the verification task passes.
- Do not delegate the coordinator's setup/preflight/plan phase to
  `flowdown-compiler`; that wastes a worker run and delays the real compile.
- Do not use a previous accepted build as the answer when the operator requested a fresh compile or recompile.
- Do not create cron jobs, scheduled watchers, or polling reminders for compile status.
- Do not guess missing bindings, credentials, provider configs, chat ids, inbox ids, prompts, or API endpoints.

## Coordinator Evidence

Before accepting, the coordinator must have:

- lint result
- source hash
- compile task result
- generated file list
- build manifest path
- compile report path
- compilation notes path and whether previous notes were read
- test result summary
- validation task result
- final acceptance method/result

If any evidence is missing, reopen the relevant task instead of accepting.
