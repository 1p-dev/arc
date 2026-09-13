---
name: flowdown-revise
description: "Apply a correction to an ALREADY-BUILT Flowdown flow by editing the existing build in place, not recompiling from scratch. Use when a flow with an accepted build needs a CODE-level change (a new branch, a fixed condition, a reworded hard-coded step). NOT for config-only changes (use flow_patch) and NOT for structural changes such as steps, triggers, RUN SKILL or schema shape, which need a full compile via flowdown-compile. Runs as one compiler task after the original job and run resume."
color: indigo
emoji: "✏️"
disable-model-invocation: true
metadata:
  easy:
    emoji: "✏️"
---

# Flowdown — Revise a built flow (edit in place, don't rebuild)

A correction to a flow that ALREADY compiled. The flow directory is self-contained, so edit what the correction changes and re-accept in seconds or minutes, rather than repeating the roughly 15-minute from-scratch compile. One compiler worker does the edit and re-acceptance in the resumed original job and run; there is no planner or full plan/build split.

## Invocation boundary

`flow_build` accepts only the current Flowdown job's server-verified pre-flight. When an operator corrects a flow after acceptance, the build chat records the amendment, refreshes the source-bound seal and readiness evidence, then calls `job_run` with the original job ID, its existing `resumeRunId`, `operation:"revise"` and the latest accepted `baseBuildId`. This resumes the original coordinator, which creates one coding task for the compiler worker. Do not create a second job, planner or plan. The operator chat does not edit generated artifact files or call `flow_build` directly.

The previous review hash protects the previous input snapshot; it is not a reason to preserve stale instructions. A durable correction changes `REVIEW.md`, after which build chat issues the replacement seal before resuming the job. Leaving `REVIEW.md` wrong to keep the old hash makes the revision incomplete and lets a later full compile restore the defect.

## When this runs — and when it does NOT

- **Use revise** for a CODE-level correction to a flow with an accepted build (new
  calculation branch, fixed condition, changed wording that lives in code, a new
  field in the output).
- **NOT config** — a list id, threshold, tone, timeout, data-source path, any value
  in `bindings.json`: that's `flow_patch` ({workspaceId, flowName, set:{…}, note}),
  which re-accepts in seconds with no edit. If the correction is only a config value,
  stop and use `flow_patch`.
- **NOT structural** — steps added/removed/reordered, a trigger-kind change, the
  first `RUN SKILL`/`RUN FLOW` in a step, a change to whether the flow owns the
  messages it triggers on, an ask-schema shape change, a template
  switch: that's a full compile via `flowdown-compile` (it re-derives the plan).

Call `flow_patch` once with the latest accepted build. If it reports that the candidate changed after its acceptance snapshot, do not retry the same patch, edit and restore source files, widen a typed binding with a different identity type, or change the agent's tool policy. The integrity guard detected drift: reload current flow/build state, then use the original job's revise or full-compile route as the correction requires. Keep binding types honest, for example an email-address list contains addresses, not contact ids.

Success = the correction is live and correct, the build re-accepted, and everything
you did not change is byte-stable.

## The surface — the flow dir holds everything you need

All in `flows/<flow>/`, alongside `FLOW.md`:

| File | What it is |
|---|---|
| `REVIEW.md` | the operator's correction(s) — authoritative; the change to apply is here |
| `business-logic.mjs` | the pure logic — where most corrections land |
| `artifact.mjs` | the runtime shell — rarely changes for a logic correction |
| `manifest.json` | the compiled contract, incl. `entryPoint.inputSchema` |
| `bindings.json` | runtime config the artifact reads (config corrections go here via flow_patch) |
| `scenarios.test.mjs` | behavioural tests |
| `build-info.json` | the last accepted build's provenance |
| `backups/<timestamp>.FLOW.md` | auto-snapshotted FLOW.md history — every accepted build writes one here if the FLOW.md content changed. Read-only audit trail; revert by copying back to `FLOW.md`. You don't manage this. |

Worker tools: `edit` (targeted edits), `flow_build` (re-accept — same gate + smoke as a
fresh build). Load `flowdown-tools` only if your edit touches `rt.*` runtime calls; a
pure logic edit needs nothing else.

## The job

Apply the `REVIEW.md` correction by changing ONLY what it requires:

1. Confirm the sealed correction is already recorded in `REVIEW.md`, then add one scenario that pins the corrected behaviour. Do not change `FLOW.md` or `REVIEW.md` after the revision seal, and do not create or copy a plan.
2. Edit `business-logic.mjs` (and `artifact.mjs` only if the change reaches the
   runtime shell).
3. Add/adjust the `scenarios.test.mjs` case for the corrected behaviour.
4. `flow_build` to re-accept. Verify the correction (run the changed scenario, or a
   direct probe).

**If `flow_build` rejects, fix it and continue — do not stop and wait.** The gate may
flag something in the EXISTING artifact that your edit didn't introduce (e.g. a
broken recipient shape from an older compile). You have the contract to fix these —
`flowdown-compiler-contacts` covers recipient shapes, the entry-point rule covers
direct-callable. Apply the fix the rejection describes, then re-run `flow_build`.
Iterate until it accepts. Only escalate to the operator for a genuinely un-resolvable
dependency (a missing roster/credential you cannot invent) — never pause on something
the rejection tells you how to fix. "I applied the edit but the build is blocked by
an existing issue" is NOT done; resolve the block and finish.

**Grounded-acceptance rejections** (the build gate now HARD-FAILS, not warns, when a
flow would do nothing real): a contact list the flow addresses is missing / empty /
has no member with a reachable channel, or a data file declared in `bindings.json`
doesn't exist. Resolve by class:
- **Roster / recipient gap** — you cannot invent who is on a list. In a TEST you may
  create + populate the list yourself via the contact tools (the operator authorised
  this for tests). Otherwise escalate to the operator.
- **Data-source gap** — provide the missing file, or switch the binding to a
  config-default source the flow can read instead, then re-accept.
When you do escalate, **speak to the operator in plain language** — they are a regular
person, not a developer. "Your finance list is empty, so this flow has no-one to
email. Who should be on it?" not "recipient list finance resolved 0 contacts". See
[[skill-first-principles]] → Who the output is for.

## Invariants that aren't obvious (the why)

- **Do not touch `manifest.json` / `entryPoint` unless the entry point itself
  changed.** A logic correction lives in `business-logic.mjs`, not the contract. Leave
  the manifest alone: `flow_build` reads `entryPoint` from the on-disk `manifest.json`
  when you don't re-pass it, so an untouched manifest keeps the flow direct-callable
  and the build re-accepts in one pass. (Editing the manifest and dropping the
  `entryPoint.inputSchema` fails the build gate and forces a full retry — observed.)
  Only when the correction actually changes the entry point do you update the manifest.
- **The re-accept is enough; do not add a second prose acceptance review.** The `flow_build` suite and changed scenario validate the revision and return per-case evidence. Finish when every returned acceptance case and the corrected scenario pass.
- **Keep everything else byte-stable.** A small, reviewable diff keeps the contract
  maintained and makes the change auditable. Regenerating the artifact defeats the
  point — that's a full compile, which you are explicitly avoiding.
- **Make the change DURABLE, or a recompile silently undoes it.** Your edit lives in
  the GENERATED `business-logic.mjs`. A future from-scratch compile re-derives that
  file from `FLOW.md` + `REVIEW.md` — it does NOT read your edit. So a code-only
  revise survives further *revises* but is LOST the next time the flow is recompiled
  from scratch, unless you also record it. Record EVERY behaviour change in
  `REVIEW.md` (the authoritative amendment the compiler honours over FLOW.md); if it
  is a permanent change to what the flow does, also reflect it in `FLOW.md` itself.
  This is the whole point of the review system (Piece 1: corrections are never lost).
  Skipping it is the quiet way a "fixed" flow regresses on its next compile —
  observed 2026-05-25: a revise edited `business-logic.mjs` + re-accepted + kept
  scenarios green but wrote no `REVIEW.md` and left `FLOW.md` stale, so the change
  would vanish on a from-scratch recompile.
- **One compiler task.** Inside the resumed original job and run, don't create more tasks or spawn workers. Edit, test and re-accept in this compiler session; the coordinator verifies the result and closes the job.

## Done — the edit is NOT the deliverable; the re-accepted build is

Editing the file is only half the job. **You are not finished until `flow_build`
returns an accepted build.** A revise that edits `business-logic.mjs` and stops there
leaves the change un-validated and the accepted build stale — as if nothing happened.
This is the single most common way a revise fails: the worker applies the edit, says
"done," and exits before re-accepting.

So, before you end your turn, confirm ALL of:
- [ ] `flow_build` was called and returned an accepted build (not just "tests pass").
- [ ] the corrected behaviour is verified (run the changed scenario, or a probe).
- [ ] the change is recorded DURABLY in `REVIEW.md` (and reflected in `FLOW.md` if it
      is a permanent behaviour change) — NOT only in the generated `business-logic.mjs`,
      which a from-scratch recompile overwrites. A revise without this passes today and
      regresses on the next full compile.

If you have only edited, your NEXT and LAST action is `flow_build` — do not end the
turn first. On a large flow the edit can eat most of a turn; budget for the build.
