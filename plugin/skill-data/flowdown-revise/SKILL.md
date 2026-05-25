---
name: flowdown-revise
description: "Apply a correction to an ALREADY-BUILT Flowdown flow by editing the existing build in place, not recompiling from scratch. Use when a flow with an accepted build needs a CODE-level change (a new branch, a fixed condition, a reworded hard-coded step). NOT for config-only changes (use flow_patch) and NOT for structural changes — steps/triggers/RUN-SKILL/schema-shape — which need a full compile via flowdown-compile. One worker, no coordinator."
color: indigo
emoji: "✏️"
disable-model-invocation: true
metadata:
  openclaw:
    emoji: "✏️"
---

# Flowdown — Revise a built flow (edit in place, don't rebuild)

A correction to a flow that ALREADY compiled. The flow directory is self-contained,
so you edit what the correction changes and re-accept — seconds-to-minutes, not the
~15-min from-scratch compile. You are ONE worker doing the whole thing; there is no
coordinator and no plan-task/build-task split.

## When this runs — and when it does NOT

- **Use revise** for a CODE-level correction to a flow with an accepted build (new
  calculation branch, fixed condition, changed wording that lives in code, a new
  field in the output).
- **NOT config** — a list id, threshold, tone, timeout, data-source path, any value
  in `bindings.json`: that's `flow_patch` ({workspaceId, flowName, set:{…}, note}),
  which re-accepts in seconds with no edit. If the correction is only a config value,
  stop and use `flow_patch`.
- **NOT structural** — steps added/removed/reordered, a trigger-kind change, the
  first `RUN SKILL`/`RUN FLOW` in a step, an ask-schema shape change, a template
  switch: that's a full compile via `flowdown-compile` (it re-derives the plan).

Success = the correction is live and correct, the build re-accepted, and everything
you did not change is byte-stable.

## The surface — the flow dir holds everything you need

All in `flows/<flow>/`, alongside `FLOW.md`:

| File | What it is |
|---|---|
| `REVIEW.md` | the operator's correction(s) — authoritative; the change to apply is here |
| `plan.md` | the compile plan: Coverage Contract + Scenarios + decisions (the working spec) |
| `business-logic.mjs` | the pure logic — where most corrections land |
| `artifact.mjs` | the runtime shell — rarely changes for a logic correction |
| `manifest.json` | the compiled contract, incl. `entryPoint.inputSchema` |
| `bindings.json` | runtime config the artifact reads (config corrections go here via flow_patch) |
| `scenarios.test.mjs` | behavioural tests |
| `build-info.json` | the last accepted build's provenance |

Tools: `edit` (targeted edits), `flow_build` (re-accept — same gate + smoke as a fresh
build). Load `flowdown-tools` only if your edit touches `rt.*` runtime calls; a pure
logic edit needs nothing else.

## The job

Apply the `REVIEW.md` correction by changing ONLY what it requires:

1. Revise `plan.md` for the change — the Coverage rows it touches + one Scenario that
   pins the corrected behaviour. Leave the rest of the plan as is.
2. Edit `business-logic.mjs` (and `artifact.mjs` only if the change reaches the
   runtime shell).
3. Add/adjust the `scenarios.test.mjs` case for the corrected behaviour.
4. `flow_build` to re-accept. Verify the correction (run the changed scenario, or a
   direct probe).

## Invariants that aren't obvious (the why)

- **Do not touch `manifest.json` / `entryPoint` unless the entry point itself
  changed.** A logic correction lives in `business-logic.mjs`, not the contract. Leave
  the manifest alone: `flow_build` reads `entryPoint` from the on-disk `manifest.json`
  when you don't re-pass it, so an untouched manifest keeps the flow direct-callable
  and the build re-accepts in one pass. (Editing the manifest and dropping the
  `entryPoint.inputSchema` fails the build gate and forces a full retry — observed.)
  Only when the correction actually changes the entry point do you update the manifest.
- **The re-accept is enough — do NOT run the from-scratch acceptance review.** The
  `flow_build` gate + smoke + your changed scenario already validate a diff. The
  coordinator's row-by-row acceptance review exists for from-scratch builds; on a
  one-row change it adds minutes (and tends to loop on `flow_runs_get`). You are not a
  coordinator; finish when `flow_build` accepts and your scenario passes.
- **Keep everything else byte-stable.** A small, reviewable diff keeps the contract
  maintained and makes the change auditable. Regenerating the artifact defeats the
  point — that's a full compile, which you are explicitly avoiding.
- **One unit of work.** Don't create tasks, spawn workers, or hand off to a
  coordinator. Plan-revise + edit + re-accept are yours, in this session.

## Done

`flow_build` accepted the re-build AND the corrected behaviour is verified. If the
correction wasn't already in `REVIEW.md`, record it there so the next compile keeps it.
