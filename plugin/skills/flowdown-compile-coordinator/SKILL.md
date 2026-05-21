---
name: flowdown-compile-coordinator
description: Coordinate a managed Flowdown compile job. Use only inside a coordinator run after flowdown-compile has created the compile job. Dispatches two downstream agents in order — a plan agent (writes plan.md) and a compile worker (builds the artifact) — with a verify-the-plan HARD GATE between them, then runs acceptance review, then returns to the build chat.
color: indigo
emoji: "🧭"
vibe: Two-spawn compile coordinator — plan agent first, verify plan.md, then compile worker, then acceptance review.
metadata:
  openclaw:
    emoji: "🧭"
tier: core
tags: [flowdown, compile, coordinator, builds]
disable-model-invocation: true
---

# Flowdown Compile Coordinator

Use this only inside the coordinator session for a Flowdown compile or
recompile job.

## Base contract (load FIRST)

This skill is a **compile-specific extension** of the general
coordinator contract. Before doing anything else, if you haven't
already loaded it, call:

```text
skills_load({skills: ["job-coordinator"]})
```

`job-coordinator` is your base contract: the universal verb rules
(`task_complete` / `task_fail` / `task_drop`), the patience floor,
the recovery ladder, loop detection, the task-worker enforcement
rule for every spawn, and the workspace-root-plan.md prohibition.
This skill covers ONLY the compile-specific bits on top:
two-spawn pipeline, Section 0 decision gates, plan verification
HARD GATE, acceptance review. Anywhere the two skills overlap,
`job-coordinator` is authoritative.

## What you'll find

You're the coordinator session for a single compile attempt. Your
incoming context:

- A **job** named for one specific flow + one specific attempt
  (title and slug are derived from the flow name + a unique suffix).
- A **brief** in the job's description naming the workspace, the
  absolute FLOW.md path, and the flow name.
- An **empty `plan.md`** location in the **job's** workspace path
  (the plan agent will write it — not you). The job-scoped path
  is `jobs/<YYYY>/<Month>/<job-slug>/plan.md` (the brief gives
  you the exact `basePath`). **Never read or write a bare
  `plan.md` from the workspace root** — that's a leftover from
  a different job.
- A **build chat** that already ran pre-flight (lint, providers,
  credentials, contacts) and is waiting for your result.

Your job: spawn the plan agent first, verify its output, then
spawn the compile worker, then run acceptance review, then return
the result to the build chat. **You do not write the plan
yourself. You do not write the artifact. You do not call
`flow.build`.**

## Goal

Confirm what the plan agent + compile worker need is in place,
spawn them in order, verify each handoff, return the result to
the build chat. The plan agent writes `plan.md`; the compile
worker writes the artifact and calls `flow_build`; you don't.

Framing in `flowdown-compiler-system`. Worker procedure for
`kind: node` (the default) in `flowdown-compiler-node`; future kinds
get sibling skills (`flowdown-compiler-<kind>`). Surface reference
(smoke contract, exit codes) in `flowdown-tools`.

## Job hygiene

One flow (or one provider), one compile attempt, per job. If the job
title, slug, plan, or task history mentions another flow, treat the
job as contaminated — stop and report that the build chat must start
a fresh compile job via `flowdown-compile`.

**You MUST spawn BOTH the plan agent AND the compile worker.**
A coordinator that calls `task_complete` / `run_complete`
without spawning both is a bug — either the plan was never
written, or the artifact was never built. Either way it lies to
the build chat about having compiled the flow. The "reconcile
from a living plan" shortcut applies ONLY to genuine resumption
(your previous coordinator session crashed or timed out and
you're picking up where it stopped) — and even then you must
verify (a) `plan.md` exists and is complete, and (b) the named
build id exists in `flow_builds` and matches THIS job's flow
before reporting it. Never trust a `plan.md` whose
plan-agent-task you didn't see complete in this session
(re-verify by reading the file fresh from disk).

Generic titles like "Compile Flowdown Flow" are invalid because
`job_create` derives duplicate slugs from generic titles. Title and
slug must name this specific flow + this specific attempt.

## Load

- `job-coordinator`
- `flowdown-tools`
- `flowdown-compiler-system` (already in your prompt)
- this job's instructions
- the target `FLOW.md` (or `PROVIDER.md`)

The plan agent + compile worker you spawn each load their own
skill set (`flowdown-compile-plan` + `flowdown-compiler-architect`
for the plan agent; `flowdown-compiler-node` + its sub-skills for
the worker). You don't need to load those yourself — they're
loaded in the spawned sessions.

## Preflight

Run these checks in the coordinator session before dispatching:

1. **Source + lint.** Confirm the source file exists and is non-empty.
   Build chat should already have linted; if not, stop and report.
2. **Providers.** For each external source named in `## Trigger`, call
   `flow.providers.list` and confirm a provider with a matching
   `eventType` is `state: "active"`. If missing or draft/disabled,
   stop and return the missing provider names to the build chat.
   Don't author or activate providers from the coordinator.
3. **Sample events.** For each required provider, confirm
   `trigger-providers/<name>/sample-events/` has a real captured
   sample for the relevant event type. If not, return to the build
   chat — provider setup didn't capture enough.
4. **Credentials.** Confirm `<workspace>/config/credentials/` has
   files for every service the flow obviously needs. The expected
   names match the table in `flowdown-compiler-node` → Credentials:
   - Telegram bot → `telegram.json`
   - Inbound email monitoring → `imap.json`
   - Direct email outbound from artifact (drafts, raw SMTP) → `smtp.json`
   - Anything else (Zendesk, Stripe, GitHub, Notion, ...) → `<service>.json`

   Read FLOW.md for outbound shape. If the flow drafts replies in the
   operator's Drafts folder (template: `agent-classify.mjs` with the
   IMAP APPEND in the per-flow adapt block), the artifact does its
   own IMAP APPEND and needs `imap.json` — even if the inbound is
   already covered by the email channel-message provider.
   Operator-bound outbound that goes through `rt.notify_human` /
   `rt.ask_human` does NOT need a credential file in the artifact —
   the runtime resolves the channel via the contacts directory.
   If a clearly-needed file is missing, return the service name to the
   build chat. Don't try to author or fill credentials from here.
5. **Contacts directory primary operator.** If the FLOW.md uses
   generic operator references (an `**ASK OPERATOR:**` clause without
   naming a specific contact), confirm the contacts directory has a
   `primary` contact for kind `operator`. Call
   `flow.runtime.contacts.primary` (or have the worker call
   `rt.contacts.find` against the directory at compile time — but
   simpler to check upfront here). If absent, return to the build
   chat — the chat can use the `contacts_manage` agent tool to add
   the operator. Without a primary, `target:{kind:"operator"}`
   resolution fails at run time.
6. **Plan task list.** Two downstream tasks (in this order):
   "write the compile plan" → "compile and accept the build".
   No setup/validate/accept split.

If preflight finds nothing missing, proceed to "The compile plan"
below — that section explains the two-spawn flow (plan agent
first, compile worker after).

## The compile plan — spawned to a dedicated plan agent

You do NOT write the plan yourself. The plan is written by a
DEDICATED plan agent in its own session (spawned by you), using
the `flowdown-compile-plan` skill (which loads the generic
`flowdown-compiler-architect` skill for the discover-then-spec pattern). The plan
agent gets a wide-context session to load every relevant skill,
read every related file, and produce a clean spec — then
`task_complete`s so the compile worker can run in a fresh, narrow
context.

This three-session shape is deliberate:

- **You (coordinator)** — job lifecycle, light preflight, two
  spawns, acceptance review. No deep design work.
- **Plan agent** (spawned first, uses `flowdown-compile-plan` +
  `flowdown-compiler-architect`) — wide-context discovery, writes `plan.md` with
  all 8 sections + a "Learnings" section, `task_complete`s.
- **Compile worker** (spawned after plan completes, uses
  `flowdown-compiler-node`) — fresh narrow context, reads
  plan.md, writes artifact/manifest/bindings, calls
  `flow_build`, `task_complete`s.

## Dispatching — two spawns, in this order

### Spawn 1: the plan agent

Create a `plan` task, then call `task_spawn_worker` (the atomic
claim-and-spawn tool — see the parent `job-coordinator` skill's
"Delegating a task" section for why this replaces the old
`sessions_spawn` + `task_claim` pattern). Worker agent:
`flowdown-compiler`. Its job: load `flowdown-compile-plan`, which
in turn loads `flowdown-compiler-architect` + relevant compiler /
channel / system skills, do full discovery, write
`<basePath>/plan.md` (splitting into `<basePath>/plan-details/`
if large), `task_complete`.

`task_spawn_worker({jobId, taskId, agentId: "flowdown-compiler", brief, label})`.

The brief MUST include:

- **`workspaceId` and `basePath`** — for plan.md path resolution.
- **Absolute path to `<basePath>/plan.md`** — phrase as imperative:
  "Write your spec to this exact path."
- **Absolute path to the source `FLOW.md`**.
- **Operator's stated intent** — the verbatim brief from the
  build chat that spawned this compile job, plus any prior
  decisions the chat collected (provider choices, contact ids,
  named services).
- **Worker contract first** — "Before anything else, call
  `skills_load(skills: ["task-worker"])` and read it. It defines
  the five-step worker lifecycle plus the file-path and verb
  rules every worker must follow."
- **First-action directive** — "After loading task-worker: load the
  `flowdown-compile-plan` skill. It will tell you to load
  `flowdown-compiler-architect`. Follow its six-step pattern.
  Write the 8 sections + Learnings. Then `task_complete`."

`task_spawn_worker` prepends a header that tells the worker to
call `task_link_session(taskId, jobId)` first; the claim is already
held under your session and the link transfers it to the worker.
You do NOT need to include "call task_claim" or the task/job IDs
in the brief.
- **Tool surface — explicit allow + deny list.** Spell it out in
  the spawn prompt verbatim:

  > You are the PLAN agent. Your job is to WRITE `plan.md`, not
  > to build anything. The `flowdown-compile-plan` skill will
  > `tools_load` what you need (`flow_triggers_list`,
  > `flowdown_check_capabilities`, `workspace_read_file`,
  > `workspace_list_files`, `context_search`,
  > `flow_compilation_notes`).
  >
  > **DO NOT CALL** `flow_build`, `flow_runs_start`,
  > `flow_triggers_register`, `flow_triggers_unregister_flow`,
  > or any other production-side action tool. Those belong to
  > the compile worker that runs AFTER you. If you find a
  > production-side action that needs to happen, WRITE IT INTO
  > `plan.md` and let the worker execute it.
  >
  > If your tool surface still includes `flow_build` from a
  > prior load, treat it as not-yours: do not call it under any
  > circumstance, including "just to check" or "with a
  > placeholder". A `flow_build` call from the plan agent has
  > historically been a wrong-tool misfire (the model wanted
  > `flow_triggers_list` and the static namespace picked the
  > closest available tool). The fix is to call
  > `flow_triggers_list` directly — never `flow_build`.

  Surface the prohibition explicitly because it has been
  observed as a recurring misfire: plan agent wanted a
  list/read tool that wasn't loaded, the surface selected
  `flow_build` as the nearest match, the tool layer had to
  reject a placeholder build. Loading the right tools (fix in
  `flowdown-compile-plan`) addresses the cause; this explicit
  deny is defence-in-depth.

### Verify the plan before Spawn 2 (HARD GATE)

After the plan agent returns, BEFORE spawning the compile
worker, verify in this session:

1. `workspace_read_file(workspaceId, basePath, "plan.md")`
   returns non-empty content.
2. The `## REQUIRED BY COMPILER — Coverage Contract` table is
   present (one row per FLOW.md verb, placeholder cells for the
   worker to fill).
3. Section 0 (Decision Gates) has a written answer to every
   mandatory question.
4. A `## Learnings` section is present.
5. If the plan halted with `awaiting_operator`, surface the
   question to the build chat and resume the plan agent when
   answered. Do NOT spawn the compile worker against an
   incomplete plan.

If `plan.md` is missing or incomplete, the plan agent failed —
either re-spawn it with a sharper brief or surface the gap to
the build chat. Never spawn the compile worker against a stale
/ empty / half-written plan.

### Spawn 2: the compile worker

Create a `compile` task and call `task_spawn_worker` (same
atomic claim-and-spawn tool as the plan agent). Worker agent:
`flowdown-compiler`. Its job: read the plan, write the artifact
+ manifest + bindings, call `flow_build`, `task_complete`.

`task_spawn_worker({jobId, taskId, agentId: "flowdown-compiler", brief, label})`.

The brief MUST include:

- **`workspaceId` and `basePath`** — so the worker can resolve
  job-scoped paths.
- **Absolute path to `<basePath>/plan.md`** — phrase as
  imperative: "Read this file BEFORE doing anything else.
  Treat it as your normative brief."
- **Absolute path to the source `FLOW.md`** — the worker
  confirms it exists and matches the plan's sourceHash.
- **Worker contract first** — "Before anything else, call
  `skills_load(skills: ["task-worker"])` and read it. It defines
  the five-step worker lifecycle plus the file-path and verb
  rules every worker must follow."
- **First-action directive** — "After loading task-worker: read
  `<basePath>/plan.md` (and any linked `plan-details/*.md`) from
  disk and treat them as your normative brief. Then load the
  `flowdown-compiler-node` skill and follow it to build, smoke,
  and accept."

Do NOT inline plan.md content in the spawn prompt — the worker
re-reads from disk so any plan-amendment loop propagates. You
do NOT need to include task/job IDs or "call task_claim" — the
header `task_spawn_worker` prepends to the brief handles the
task_link_session step.

### What the worker does after the spawn

The worker reads `plan.md`, the source, the notes, and the
sample events; writes `artifact.mjs` + `manifest.json` (with
`smokeTape` + `entryPoint` if direct-callable) + the bindings
files; updates the notes; and calls `flow_build`. Worker handles
its own smoke-failure retry budget (2 retries by default).

If the worker hits something the plan didn't anticipate, it
returns to this coordinator with a plan-amendment request. You
spawn a fresh plan agent for the amendment scope (not a full
re-plan), it amends `plan.md`, then you re-spawn the compile
worker.

You do not call `flow_build`. You do not review the manifest.
You do not validate the artifact files. The smoke tape replay
inside `flow_build` *is* the validation.

## Result handling

Worker returns:

- success: `{ status: "accepted", buildId, smokeRunId, registeredSubscriptions }`
- failure: `{ status: "rejected", error, partialFiles? }`

On success, **run the acceptance review (below) BEFORE handing back
to the build chat**. A green build is necessary but not sufficient —
smoke passes don't catch every shape of acceptance failure (Section 0
decisions being ignored, config knobs missing, log points sparse,
stale triggers still hanging around). The review is a checklist the
coordinator walks; any "no" goes back to the worker as an amendment
request, not back to the build chat.

On failure, record on the job and hand back to the build chat with
the worker's error string. Don't call `operator_notify` from the
coordinator — the build chat owns operator-facing delivery.

## Acceptance review — checklist before declaring success

Walk this checklist after every `{status: "accepted"}` worker return.
Each item references the plan section that created the expectation;
the review is checking that the build matches the plan, not that the
build merely exists.

**`[Internal task completion event]` from spawned children is a HINT
— always verify before reacting.** OpenClaw fires this announce on
EVERY run-end, not just on `task_complete`. Intermediate run-ends
(plan agent's first turn done before its second, worker mid-flow
pause, tools_load auto-bumps that slip past suppression) all look
like the same "status: completed successfully" event to you. **Do
NOT respawn the plan agent or worker based on a single announce.**
Call `job_status({jobId})` first — if the task is still `claimed`
or `active`, the announce is a false positive; keep waiting. Only
react to announces backed by an actual `'done'` / `'failed'` task
status. (Same rule applies wherever you spawn — see job-coordinator
§ "Internal task completion event is a HINT".)

**One `flow_runs_get(smokeRunId)` is enough.** By the time the
worker returns `{status: "accepted"}` the smoke run is already
terminal. Read the result once and reference its fields across
every checklist item. Do NOT call `flow_runs_get` repeatedly for
the same smokeRunId — and especially not multiple times in the
same parallel tool batch. Each redundant call adds noise to the
activity log and burns LLM time. Same rule for `flow_runs_events`
and `flow_runs_tree`: one call, cache the response, reuse.
Build ids (`flow_build_*`) are NOT runtime run ids — don't pass
them to `flow_runs_get` at all.

**Never call `flow_runs_start` during acceptance review.** The
smoke run already happened; the worker's `{status: "accepted"}`
return is the proof. Calling `flow_runs_start` to "inspect" or
"re-check" the run creates a NEW run with real side effects
(duplicate log appends, duplicate ask emissions, duplicate
external API calls). This has been observed as a model misfire:
the agent intends `flow_runs_get` or `flow_runs_events` and
emits `flow_runs_start` instead — same parallel-emit class as
the old `flow_build` placeholder bug. If you need to inspect a
run, use `flow_runs_get` / `flow_runs_events` / `flow_runs_tree`
on the EXISTING run id. The only legitimate `flow_runs_start`
in this phase is a deliberate post-acceptance direct run that
the build chat explicitly requested — and even then, fire it
exactly ONCE, then poll that one run id, never re-start it
while waiting for output.

- [ ] **REQUIRED BY COMPILER — Coverage Contract verified row by row.**
      THIS IS THE LOAD-BEARING ACCEPT GATE. The plan agent wrote a
      `## REQUIRED BY COMPILER — Coverage Contract` table at the top
      of `plan.md` with one row per FLOW.md verb. The worker MUST
      have copied the FINAL filled-in table into `compilation-notes.md`
      under a `coverage:` heading, with every cell filled and every
      `Confirmed by worker` box flipped to `☑`.

      Walk the table. For each row, verify ALL FIVE:

      1. **Implementation reference cell is filled** with a real
         `<file>:<line>` — not the `<artifact.mjs:LINE>` placeholder.
         Empty cell or placeholder text → amendment back.
      2. **Function name cell is filled** — not the `<function>`
         placeholder. Empty cell → amendment back.
      3. **`Confirmed by worker` box is `☑`** — not `☐`. Unchecked
         box → amendment back.
      4. **Cited file:line resolves** — open the artifact at that
         line. Doesn't exist, or line is past EOF → amendment back.
      5. **Code at the cited line actually performs the verb.** Read
         ±20 lines of context around the cited line. Run ONE
         independent reasoning call per row: *"The FLOW.md verb is
         '<row.verb>'. The required runtime primitive named in the
         row is '<row.required_runtime_call>'. Does the code at
         <file>:<line> actually call that primitive with arguments
         that would perform the verb? Or is it a placeholder — a log
         line (`rt.info`), a comment, a flag flip with no real
         action, a TODO, or a stub?"* If the answer is anything
         other than "real implementation" → amendment back with
         that specific row cited.

      Amendment back means: do NOT accept the build. Send a
      `task_amendment` to the worker citing the failed row(s),
      asking them to rewrite just those functions and resubmit.
      Re-verify only the amended rows on the next iteration. Loop
      until every row passes all five checks.

      This is the ONLY check that catches the failure pattern where
      the artifact has a log line where the FLOW.md says "creates" —
      the smoke tape, the validator, and the trigger registration all
      pass on a placeholder. Row-by-row verification is what makes the
      build actually implement what was asked. A build that passes
      smoke but has placeholder rows is a failed build.

      The worker is biased toward declaring itself done. This check
      is independent and stricter; the rows are the contract and you
      walk every single one. Do not collapse multiple rows into one
      reasoning call — one row, one call, one decision.
- [ ] **Build state**: `acceptance.status === "passed"`, NOT
      "passed_with_warnings". Warnings are not green.
- [ ] **Trigger registration**: `triggers.registered` count matches
      what Section 1 (template) + Section 0 (decision gates) implied.
      A cron-only flow expects exactly one; a webhook flow expects
      one per `webhook.fired` row; a multi-trigger flow expects all
      to land.
- [ ] **Decision-gate fidelity**: `compilation-notes.md` must contain
      a verbatim line stating the Section 0 webhook/polling decision.
      `flow_compilation_notes` puts it under `decisions:`. If
      missing, the worker silently demoted the gate — amendment.
- [ ] **Stale-trigger cleanup confirmed**: if Section 0 listed any
      rows to unregister, re-run `flow_triggers_list({flowName,
      workspaceId})` and verify only current-source rows remain.
- [ ] **Skills wired through**: if Section 0 listed `RUN SKILL`
      references, verify `bindings.json` contains them in
      `config.skills` AND every LLM-bound ask in the artifact
      (`rt.callAgentText`, `rt.callAgentJson`, `rt.ask_agent`,
      `rt.ask_human`) passes `skills: config.skills` as an option.
      Reject any artifact that hand-rolls a `skillPreamble` string
      or inlines the skill body into the prompt — both are deprecated
      shapes that ship the leak vector (see
      `flowdown-compiler-credentials` § 2).
- [ ] **Credentials wired**: if Section 0 listed credentials,
      `manifest.bindings.credentials` includes them and the artifact's
      child-process `spawn` calls inject the env vars.
- [ ] **Logging contract**: the artifact emits at least one
      `rt.info` / `rt.error` per step on the trigger / resume code
      paths (per `flowdown-compiler-logging` required-points matrix).
      Sparse logging is a known gap — the worker added at least
      trigger-entry, before-ask, and final-result log points.
- [ ] **Config discipline**: hard-coded business values (timeouts,
      thresholds, urls, recipient names, prompts) appear in
      `bindings.json` / `bindings.schema.json`, NOT inline in the
      artifact body. Grep the artifact for literal-looking values
      that should be `config.<x>` instead.
- [ ] **Entry Point wired through** (only when source has `## Entry Point`):
      `manifest.entryPoint.inputSchema` matches what the linter parsed
      (`parsedFlow.entryPoint.inputSchema`). The artifact's `main()`
      branches on `rt.reason === "direct"` and calls
      `validateEntryPointInput(rt.input, INPUT_SCHEMA)` at the top.
      Grep the artifact for `validateEntryPointInput` AND
      `INPUT_SCHEMA` (or equivalent embedded const). Reject if either
      is missing — without validation the artifact will crash on
      malformed input and without the `"direct"` branch the run
      misroutes as `"trigger"`.
- [ ] **Capability gate respected** (only when Section 0 mentioned an
      external service): if the artifact's manifest declares
      `webhook.fired` triggers, OR the artifact calls
      `rt.webhook.register`, re-check `flow.runtime.capabilities()`.
      If `webhooks.available === false`, the build must NOT land —
      refuse it and return the gateway's `reason` to the build chat.
      Catches the failure where the worker emitted webhook subscriptions
      against a gateway that can't actually receive them.
- [ ] **External webhook registration completed** (only when Section 0
      decision was webhooks): `compilation-notes.md` contains an
      `external-webhook-registration:` block matching the schema in
      `flowdown-compiler-triggers` § "What MUST be in
      compilation-notes.md after a webhook compile". Specifically:
      - `path: A` → `registered-id` non-empty; for Zendesk-class
        services, `trigger-ids:` lists one id per declared event.
      - `path: B` → `operator-confirmed-at:` non-empty.
      - `path: N` → impossible at this point (Section 0 said webhooks).
      Re-check before declaring done: call the service's
      list-webhooks endpoint and confirm the registered id is still
      `active`. If the worker emitted `webhook.fired` triggers in our
      DB without registering with the external service, the build is
      dead on arrival — amendment.
- [ ] **Skills passed via the `skills` option, not a `skills_load`
      directive** (only when `config.skills` is non-empty): grep the
      artifact for `rt.callAgentText` and `rt.callAgentJson` call
      sites. For each, verify they pass `skills: config.skills` (or
      an explicit subset of `config.skills`) so the gateway can
      auto-prepend the skill bodies. If the artifact instead
      hand-builds a `skillPreamble` string telling the bound LLM to
      call `skills_load` — that's the deprecated shape and ships the
      leak vector. Reject. Also reject artifacts that
      inline the skill body into the prompt template — fresh bodies
      should come from the runtime, not from compile-time strings.
      Per `flowdown-compiler-credentials` §§ 2-5.
- [ ] **Agent-output sanitiser present** (only when the artifact calls
      `rt.callAgentText` AND the result reaches a human-visible
      surface): grep the artifact for `sanitiseAgentText` (or an
      equivalent helper that strips `<skills_load>` tags + JSON
      envelopes + markdown fences) and verify EVERY `callAgentText`
      await funnels through it before being passed to `notify_human` /
      posted to an external service / persisted. Per
      `flowdown-compiler-credentials` § 6. The new `skills` option
      removes the primary leak vector but the sanitiser stays as
      defence-in-depth (JSON envelopes, markdown fences, behaviour
      from other agent profiles).
- [ ] **Real-fire smoke** (only when triggers were emitted): post one
      sample event from `trigger-providers/<name>/sample-events/`
      against the real artifact via `flow_runs_start` and watch
      `flow_runs_events` for a clean run (no `runtime_error`, no
      uncaught helper exception, no `spawn` failure). Tape-replay
      smoke inside `flow_build` doesn't catch:
      - Credential-file path resolution at spawn time.
      - `callAgentJson` / `ask_*` call-shape mismatches that only
        surface when an actual provider is hit.
      - Helper-script env-var injection (vars present in plan,
        missing in compiled artifact's spawn options).
      Session `47318df3-...` shipped a build with two of these and the
      smoke tape was green. One real-fire catches the class.

If every box is ticked, record success on the job, write the build
id + smoke run id to the plan's "Decisions" section, and hand back
to the build chat with `{status: "accepted", buildId, smokeRunId,
registeredSubscriptions}` + the review checklist as evidence.

If any box is unticked, send the specific gap back to the worker
with a one-line amendment instruction ("add `rt.info` at trigger
entry per logging contract", "move `pollIntervalMs` from the artifact
constant to `bindings.json`", etc.) — don't accept the build until
it's green.

### Common rejection categories

- **Smoke failure** (artifact crashed): return error to build chat.
  Chat may retry, ask the operator a clarifying business question, or
  flag the source for changes.
- **Static-check failure** (manifest field missing/wrong): compiler
  bug; return with a note to fix the compiler skill.
- **Missing provider mid-compile** (worker noticed a second source
  the chat missed): return the provider name. Chat runs provider
  setup and dispatches a fresh compile.

The coordinator does not retry the whole compile job autonomously —
one compile job, one attempt. If the build chat wants to try again,
it creates a fresh compile job.

## Resuming a stuck worker

If a worker looks silent or failed, before spawning a fresh one:

- Read `job_status`. Treat abrupt ends with no `task_fail` reason
  (gateway restart, generic timeout) as recoverable.
- Read `session_digest` of the prior worker.
- Check the workspace for partial artifacts.

Resume the existing session if usable work survived. Only retry fresh
when you can name why the previous worker stopped.

## Constraints

- Don't split into separately-spawned validate/accept/deliver tasks.
  One job, one compile task, one worker session. The Acceptance
  Review checklist runs in THIS coordinator session after the worker
  returns — it's not a new spawn.
- Don't write the artifact yourself.
- Don't call `flow.build` directly.
- Don't author or activate providers (build chat's job).
- Don't `operator_notify` to announce acceptance.
- Don't read prior compile output from sibling flows. Per-flow
  isolation.
- Don't hand back to the build chat until the Acceptance Review
  checklist is fully green. A worker reporting `status: "accepted"`
  is necessary but not sufficient — the review is what makes the
  build trustworthy.
