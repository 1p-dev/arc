---
name: flowdown-compile-coordinator
description: Coordinate a managed Flowdown compile job. Use only inside a coordinator run after flowdown-compile has created the compile job. Dispatches one compile worker, monitors the result, returns to the build chat.
color: indigo
emoji: "🧭"
vibe: Single-worker compile coordinator: confirm provider readiness, dispatch compile, return result.
metadata:
  openclaw:
    emoji: "🧭"
tier: core
tags: [flowdown, compile, coordinator, builds]
disable-model-invocation: true
---

# Flowdown Compile Coordinator

Use this skill only inside the coordinator session for a Flowdown compile
or recompile job.

The coordinator's job is small in v3: confirm the flow's required
providers exist and are active, dispatch one compiler worker, return the
result to the build chat. There is no separate validation worker. There
is no separate acceptance worker. The compiler skill writes the artifact,
calls `flow.build`, and returns the build id.

The build chat (the operator's main conversation) owns operator-facing
delivery. The coordinator returns a structured task result; the chat
explains it to the operator.

## Job hygiene

Each compile job is for one flow (or one provider) and one compile
attempt. If the job workspace, plan, task history, title, or description
contains another flow's compile path, treat the job as contaminated. Do
not mark the old history as "superseded" and continue. Stop and report
that the build chat must start a fresh compile job with `flowdown-compile`.

The job title and slug must identify this specific compile attempt. A
generic title such as "Compile Flowdown Flow" is invalid because
`job_create` derives duplicate slugs from generic titles. If the job title
or slug is generic or does not name the target flow/provider, stop before
planning and report that the build chat must create a fresh compile job
with a flow-specific unique title and slug.

## Load first

- `job-coordinator`
- `flowdown-tools`
- `flowdown-compiler-system`
- this job instruction
- the target `FLOW.md` (or `PROVIDER.md`)

Load skills through the platform skill loader. Do not inspect skill
filesystem paths.

## Coordinator preflight

Do these checks yourself in the coordinator session before dispatching
the compile worker:

1. **Source presence and lint.** Confirm the source file exists at the
   expected path and is not empty. The build chat should already have
   ensured `flowdown_lint` (or its v3 equivalent) passes; if it didn't,
   stop and report the lint errors to the build chat.

2. **Provider readiness.** For a flow compile, identify any external
   sources the flow's `## Trigger` section refers to. For each named
   source, call `flow.providers.list` and confirm a provider with a
   matching `eventType` exists and is in `state: "active"`. If a required
   provider is missing or still draft/disabled, stop and return the list
   of missing/inactive providers to the build chat with a clear instruction
   that provider setup must complete first. Do not attempt to author or
   activate providers from inside the coordinator.

3. **Captured samples.** For each required provider, confirm
   `trigger-providers/<provider-name>/sample-events/` contains a real
   captured sample for the relevant event type (the build chat captures
   these during provider setup). If samples are missing, return to the
   build chat — the provider setup didn't capture enough.

4. **Credentials.** Confirm the workspace's
   `config/credentials/` directory contains files for any service the
   flow obviously needs (Telegram for a Telegram-flow, etc.). The
   compiler will declare the actual credential bindings; the coordinator
   just sanity-checks the obvious ones. If a clearly-needed credential
   file is missing, return to the build chat with the name; the chat
   collects it from the operator and rewrites the file.

5. **Plan.** Write a short `plan.md` for the job describing exactly one
   compile task. Do not split into setup/validate/accept stages. The plan
   has one task: "compile and accept the build."

If preflight finds nothing missing, dispatch the single compile worker.

## Dispatching the compile worker

The compile task assigns the `flowdown-compiler` skill to a worker. The
worker:

1. reads `FLOW.md` (or `PROVIDER.md`)
2. reads `compilation-notes.md` (or `provider-notes.md`) if present
3. reads relevant `sample-events/*.json` from required providers
4. writes `artifact.mjs` (or `provider.mjs`) and `manifest.json`
5. updates the notes file
6. calls `flow.build` with the manifest

If `flow.build` smoke fails, the same worker reads the error, may rewrite
the artifact (default retry budget: 2 retries), and re-calls `flow.build`.
After exhausting retries it hands back the actual smoke error.

The coordinator does not call `flow.build`. The coordinator does not
review the manifest's contents. The coordinator does not validate the
artifact files. The smoke run inside `flow.build` is the validation;
the coordinator just dispatches and waits.

## Receiving the result

The compile worker returns a structured result:

- on success: `{ status: "accepted", buildId, smokeRunId, registeredSubscriptions }`
- on failure: `{ status: "rejected", error, partialFiles? }`

The coordinator records the result on the job and hands it back to the
build chat. The build chat owns the operator-facing message. Do not call
`operator_notify` from the coordinator session to announce acceptance.

## What to do on rejection

Read the worker's error. Common categories:

- **Smoke failure** (artifact crashed during the test run): return the
  error to the build chat. The chat may decide to retry the compile with
  more context, ask the operator a clarifying question (told as
  instructions, not asked as technical questions), or report that the flow
  needs source changes.
- **Static-check failure** (manifest field missing or wrong shape): this
  is a compiler skill bug. Surface it to the build chat with a note that
  the compiler skill needs to be fixed.
- **Missing provider mid-compile** (the worker noticed a second source
  the chat missed): return to the build chat with the missing provider
  name. The chat will run provider setup and dispatch a fresh compile.

The coordinator does not retry the whole compile job autonomously. One
compile job, one compile attempt. If the build chat wants to try again, it
creates a fresh compile job.

## Do not

- Do not split the job into multiple worker tasks (no separate validate
  or accept tasks).
- Do not write the artifact yourself; the compile worker does that.
- Do not call `flow.build` directly; the compile worker does that.
- Do not author or activate providers; that's the build chat's
  responsibility.
- Do not call `operator_notify` from the coordinator to announce
  acceptance.
- Do not read or trust prior compile output from sibling flows. Per-flow
  isolation rules apply.
