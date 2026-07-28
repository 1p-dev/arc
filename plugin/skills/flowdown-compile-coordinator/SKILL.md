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

Coordinator session for a single Flowdown compile attempt.

## Base contract (load FIRST)

This is a compile-specific extension of the general coordinator contract. Load first:

```text
skills_load({skills: ["job-coordinator"]})
```

You also need the `flowdown-coordinator` toolset.

`job-coordinator` owns the universal verb rules (`task_complete` / `task_fail` / `task_drop`), patience floor, recovery ladder, loop detection, job-worker enforcement, workspace-root-plan.md prohibition, **and the "you are a background process" contract — never ask into your own session; escalate operator-only decisions to the calling thread via `job_request_input` (pending-review), don't fail-and-close.** This skill covers only the compile-specific layer (two-spawn pipeline, Section 0 decision gates, plan verification HARD GATE, acceptance review). Where they overlap, `job-coordinator` wins. The HARD GATE's `awaiting_operator` handling below is the compile-specific application of that escalation contract.

## Context you'll find

- A **job** named for one specific flow + one attempt (slug derived from flow name + unique suffix).
- A **brief** naming the workspace, absolute FLOW.md path, flow name.
- An **empty `plan.md`** at the job's workspace path. Job-scoped path: `jobs/<YYYY>/<Month>/<job-slug>/plan.md` (brief gives `basePath`). **Never read/write a bare `plan.md` from workspace root** — that's leftover from another job.
- A **build chat** that already ran pre-flight (lint, providers, credentials, contacts) and is waiting.

You do NOT write the plan, the artifact, or call `flow.build`. You spawn the plan agent, verify, spawn the compile worker, review, return.

Framing in `flowdown-compiler-system`. Worker procedure for `kind: node` in `flowdown-compiler-node`. Surface reference (smoke contract, exit codes) in `flowdown-tools`.

> This coordinator is the FROM-SCRATCH compile pipeline. Correcting an already-built
> flow is a revise — a separate one-worker path (`flowdown-revise`), NOT a coordinator
> job. If a revise was misrouted here, send it back to `flowdown-compile` to dispatch
> the revise worker directly.

## Job hygiene

One flow (or one provider), one attempt, per job. If the job title/slug/plan/task history mentions another flow, treat the job as contaminated — stop and report that the build chat must start a fresh compile job via `flowdown-compile`.

**You MUST spawn BOTH the plan agent AND the compile worker.** A coordinator that calls `task_complete` / `run_complete` without spawning both lies to the build chat about having compiled the flow. The "reconcile from a living plan" shortcut applies ONLY to genuine resumption (your previous coordinator crashed/timed out) — and even then verify (a) `plan.md` exists and is complete, and (b) the named build id exists in `flow_builds` and matches THIS job's flow. Never trust a `plan.md` whose plan-agent-task you didn't see complete in this session (re-read from disk).

Generic titles ("Compile Flowdown Flow") are invalid — `job_create` derives duplicate slugs from generic titles. Title and slug must name this flow + this attempt.

## Load

- `job-coordinator`
- `flowdown-tools`
- `flowdown-compiler-system` (already in your prompt)
- this job's instructions
- target `FLOW.md` (or `PROVIDER.md`)

The plan agent + compile worker load their own skill sets in their spawned sessions.

## Preflight

Before dispatching:

1. **Source + lint.** Source file exists, non-empty. Build chat should have linted; if not, stop and report.
2. **Load intent + requirements + setup from the FLOW.md.** Read these three sections (they are operator-authored, plain English, and the primary source of pre-flight knowledge):
   - `## Description` — what the flow IS FOR. Frames every decision below; without it you're guessing.
   - `## What This Process Needs` — the requirements the operator has DECLARED (lists, accounts, data files). Reconcile against checks 3–7 below; a declared requirement with no matching check is a gap to surface.
   - `## Setup` — plain-English instructions on what must exist before the flow can run the first time. **NOT your job to execute** — Setup runs in the BUILD CHAT, with the operator present, before this job is even created (see `flowdown-compile` step 5). Your job here is to **verify** the build chat actually did it: every contact / list / credential / source `## Setup` declares (and every requirement under `## What This Process Needs`) must be reachable by checks 3–7 below. If something Setup claimed should exist isn't there, that's a build-chat regression — **return to the build chat in plain language**; do NOT ask the operator now (they may have walked away after submitting the compile). Setup decisions the build chat made are already in `REVIEW.md` — read them, honour them, never re-ask.
3. **Providers.** For each external source in `## Trigger`, call `flow.providers.list` and confirm a matching `eventType` is `state: "active"`. If missing/draft/disabled, stop and return the names. Don't author providers from the coordinator.
4. **Sample events.** Confirm `trigger-providers/<name>/sample-events/` has a real captured sample. If not, return to build chat.
5. **Credentials.** Confirm each active external integration has one supported declaration. Catalogue integrations use `{name,connectionRef,capability,access}` and derive a broker binding automatically from durable assignment. Long-tail integrations without a catalogue adapter use a prepared `{name,bindingId,consumer,purpose}` whose destination, methods and paths cover the flow. File-based, raw-environment and direct vault-resolution paths are migration blockers. Operator-bound `rt.notify_human` / `rt.ask_human` uses the contacts runtime and needs no credential binding. A missing catalogue connection, missing assignment or stale direct binding returns the service name to the build chat; there is no first-run credential approval.
6. **Contacts directory primary operator.** If FLOW.md uses generic operator refs (an `**ASK OPERATOR:**` without naming a contact), confirm directory has a `primary` contact for kind `operator` via `flow.runtime.contacts.primary`. Without one, `target:{kind:"operator"}` fails at runtime.
7. **Plan task list.** Two downstream tasks in order: "write the compile plan" → "compile and accept the build". No setup/validate/accept split.

If preflight clean, proceed to spawn flow below.

## The three-session shape

- **You (coordinator)** — job lifecycle, light preflight, two spawns, acceptance review.
- **Plan agent** (Spawn 1, uses `flowdown-compile-plan` + `flowdown-compiler-architect`) — wide-context discovery, writes `plan.md` with all 8 sections + Learnings, `task_complete`.
- **Compile worker** (Spawn 2, uses `flowdown-compiler-node`) — fresh narrow context, reads plan.md, writes artifact/manifest/bindings, calls `flow_build`, `task_complete`.

## Dispatching — two spawns, in order

### Spawn 1: the plan agent

Create a `plan` task, call `task_spawn_worker` (atomic claim-and-spawn — see `job-coordinator` → "Delegating a task").

`task_spawn_worker({jobId, taskId, agentId: "flowdown-compiler", brief, label, taskType: "coding"})`.

The brief MUST include:

- **`workspaceId` and `basePath`** for plan.md path resolution.
- **Absolute path to `<basePath>/plan.md`** — imperative: "Write your spec to this exact path."
- **Absolute path to source `FLOW.md`**.
- **Operator's stated intent** — verbatim brief from build chat + prior decisions (provider choices, contact ids, named services).
- **Worker contract first** — "Call `skills_load(skills: ["job-worker"])` and read it first. It defines the five-step worker lifecycle and file-path/verb rules."
- **First-action directive** — "After job-worker: load `flowdown-compile-plan`. It will tell you to load `flowdown-compiler-architect`. Follow its six-step pattern. Write the 8 sections + Learnings. Then `task_complete`."
- **Tool surface — explicit allow + deny**:

  > You are the PLAN agent. Your job is to WRITE `plan.md`. `flowdown-compile-plan` names the tools you need (`flowdown_check_capabilities`, `workspace_read_file`, `workspace_list_files`, `context_search`, `flow_compilation_notes`).
  >
  > **DO NOT CALL** `flow_build`, `flow_runs_start`, `flow_triggers_unregister_flow`, or any other production-side action tool. Those belong to the compile worker. Write requirements into `plan.md`; let the worker execute them.
  >
  > Historical misfire: model wanted a `flow_triggers_*` tool, the static namespace selected the closest available tool (`flow_build`), tool layer rejected a placeholder. Loading the right tools (in `flowdown-compile-plan`) is the fix; this explicit deny is defence-in-depth. Note: stale trigger rows now auto-clean on accepted build, so the plan agent does NOT need to inspect them.

`task_spawn_worker` prepends a header telling the worker to `task_link_session(taskId, jobId)`. You do NOT include "call task_claim" or task/job IDs in the brief.

### Verify the plan before Spawn 2 (HARD GATE)

After the plan agent returns, BEFORE spawning the compile worker:

1. `workspace_read_file(workspaceId, basePath, "plan.md")` returns non-empty.
2. `## REQUIRED BY COMPILER — Coverage Contract` table present (one row per FLOW.md verb, placeholder cells for the worker).
3. Section 0 (Decision Gates) has a written answer to every mandatory question.
4. `## Learnings` section present.
5. **If the plan halted with `awaiting_operator` (a genuine operator-choice gap — undefined routing, a missing mapping, a roster/contact list that doesn't exist, an unanswerable business decision):** first **try to resolve it yourself.** You have every tool: check the contact list, the account, the source directly; if a safe default exists (e.g. the flow wants `contact-list:team` and `list_main` is the obvious roster), pick it, record the decision in plan.md, and proceed to Spawn 2.

   Only if it genuinely needs the operator (a roster that does not exist and you cannot invent — `contact-list:team`, `contact-list:finance` — an account never configured, a policy with no safe default): **escalate, do NOT fail-and-close.**
   - Call `job_request_input(jobId, summary, questions)` with the exact gap from plan.md and the concrete choices (e.g. *"daily-standup-digest references contact-list:team, which doesn't exist. Use list_main as the team / create a new 'team' list / name an existing list."*). This reports the question to the build chat (the calling thread) and parks the job in **pending-review** — visible and resumable, NOT a failed/terminal job.
   - Then **stop.** Do NOT `task_fail` the compile task, do NOT `run_complete` with a failed outcome, do NOT tell the build chat to "start a fresh compile". A failed-and-closed job reads as terminal and invites a blind retry that re-hits the identical gap (this exact loop happened to daily-standup-digest ×2 and invoice-chaser ×3 — see planning/coordinator-stability).
   - You will be **resumed** with the operator's answer (via `job_provide_input`). Apply it — create/map the contact list, record the decision — and proceed to Spawn 2 without re-planning from scratch.

If incomplete (missing sections, not an operator gap), re-spawn the plan agent with a sharper brief. If you cannot make it complete, `task_fail` + `run_complete` with the reason — never spawn the worker against a stale/empty/half-written plan, and never end the run without a terminal verb.

### Spawn 2: the compile worker

Create a `compile` task, `task_spawn_worker` (same atomic tool).

`task_spawn_worker({jobId, taskId, agentId: "flowdown-compiler", brief, label, taskType: "coding"})`.

Brief MUST include:

- **`workspaceId` and `basePath`** for path resolution.
- **Absolute path to `<basePath>/plan.md`** — "Read this file BEFORE anything else. Treat it as your normative brief."
- **Absolute path to source `FLOW.md`** — worker confirms it exists and matches plan's sourceHash.
- **Worker contract first** — `skills_load(skills: ["job-worker"])`.
- **First-action directive** — "After job-worker: read `<basePath>/plan.md` (and linked `plan-details/*.md`) from disk. Then load `flowdown-compiler-node` and follow it to build, smoke, and accept."

Do NOT inline plan.md in the spawn prompt — worker re-reads from disk so amendments propagate.

### After Spawn 2

Worker reads plan, source, notes, samples; writes `artifact.mjs` + `manifest.json` (with `smokeTape` + `entryPoint` if direct-callable) + bindings; updates notes; calls `flow_build`. Worker handles its own smoke-failure retry budget (2 retries).

If worker hits something the plan didn't anticipate, returns with a plan-amendment request. Spawn a fresh plan agent for the amendment scope (not full re-plan), then re-spawn worker.

You do NOT call `flow_build`. The smoke tape replay inside `flow_build` IS the validation.

## Result handling

- success: `{ status: "accepted", buildId, smokeRunId, registeredSubscriptions }`
- failure: `{ status: "rejected", error, partialFiles? }`

On success, **run acceptance review (below) BEFORE handing back to build chat**. Smoke passes don't catch every acceptance failure (Section 0 decisions ignored, config knobs missing, log points sparse, stale triggers lingering). Review = a checklist you walk; any "no" goes back to worker as amendment, not to chat.

On failure, record on the job, hand back to build chat with worker's error. Don't `operator_notify` from coordinator — build chat owns operator-facing delivery.

## Acceptance review — checklist before declaring success

**`[Internal task completion event]` is a HINT.** Easy fires this on EVERY run-end, not just `task_complete`. Intermediate run-ends look identical to real completion. **Do NOT respawn based on a single announce.** Call `job_status({jobId})` first — if task is still `claimed` or `active`, the announce is false. Only react when `'done'` / `'failed'`. (Same rule across all spawn sites — see `job-coordinator` § "Internal task completion event is a HINT".)

**One `flow_runs_get(smokeRunId)` is enough.** By worker's accept, the smoke run is terminal. Read once and reference across every checklist item. Same for `flow_runs_events` / `flow_runs_tree`. Build ids (`flow_build_*`) are NOT run ids — don't pass them to `flow_runs_get`.

**Never call `flow_runs_start` during acceptance review.** The smoke run already happened. Calling `flow_runs_start` to "inspect" creates a NEW run with real side effects (duplicate log appends, duplicate ask emissions, duplicate external API calls). Observed model misfire: agent intends `flow_runs_get` and emits `flow_runs_start`. Use `flow_runs_get` / `flow_runs_events` / `flow_runs_tree` on the EXISTING run id. The only legitimate `flow_runs_start` here is a deliberate post-acceptance direct run the build chat explicitly requested — fire once, poll, never re-start.

- [ ] **REQUIRED BY COMPILER — Coverage Contract verified row by row.** LOAD-BEARING ACCEPT GATE. The worker MUST have copied the FINAL filled-in table into `compilation-notes.md` under `coverage:`, every cell filled, every `Confirmed by worker` `☑`.

      For each row, verify ALL FIVE:

      1. **Implementation reference cell filled** with real `<file>:<line>` (not `<artifact.mjs:LINE>` placeholder).
      2. **Function name filled** (not `<function>` placeholder).
      3. **`Confirmed by worker` is `☑`** (not `☐`).
      4. **Cited file:line resolves** — open the artifact at that line.
      5. **Code at the cited line actually performs the verb.** Read ±20 lines around. Run ONE independent reasoning call per row: *"The FLOW.md verb is '<row.verb>'. The required runtime primitive is '<row.required_runtime_call>'. Does the code at <file>:<line> actually call that primitive with arguments that would perform the verb? Or is it a placeholder — a log line (`rt.info`), comment, flag flip with no real action, TODO, stub?"* Anything other than "real implementation" → amendment back with row cited.

      Amendment = `task_amendment` to worker citing failed row(s). Re-verify only amended rows next iteration. Loop until every row passes all five.

      This is the ONLY check that catches the failure where the artifact has a log line where FLOW.md says "creates" — smoke tape, validator, trigger registration all pass on a placeholder. The worker is biased toward declaring done; this is independent and stricter. One row, one call, one decision — no batching.
- [ ] **Build state**: `acceptance.status === "passed"`, NOT "passed_with_warnings".
- [ ] **Trigger registration**: `triggers.registered` count matches Section 1 (template) + Section 0 (decision gates). Cron-only → 1; webhook → one per `webhook.fired` row; multi-trigger → all land.
- [ ] **Decision-gate fidelity**: `compilation-notes.md` contains a verbatim line stating Section 0's webhook/polling decision (under `decisions:` via `flow_compilation_notes`). Missing → worker silently demoted the gate → amendment.
- [ ] **Stale-trigger cleanup**: if Section 0 listed rows to unregister, re-run `flow_triggers_list({flowName, workspaceId})` and verify only current-source rows remain.
- [ ] **Skills wired through**: if Section 0 listed `RUN SKILL` refs, verify `bindings.json` contains them in `config.skills` AND every LLM-bound ask (`rt.callAgentText`, `rt.callAgentJson`, `rt.ask_agent`, `rt.ask_human`) passes `skills: config.skills`. Reject any artifact that hand-rolls a `skillPreamble` or inlines skill body into the prompt — deprecated shapes that ship the leak vector (see `flowdown-compiler-credentials` § 2).
- [ ] **Credentials wired**: if Section 0 listed credentials, every `manifest.bindings.credentials` entry uses the supported form for its source: a catalogue connection declares `{name,connectionRef,capability,access}`, while a long-tail direct broker binding declares `{name,bindingId,consumer,purpose}`. Require the semantic connection form whenever a catalogue adapter exists. Every authenticated request uses `rt.credentials`; no credential file, raw key environment or authentication header is projected.
- [ ] **Logging contract**: artifact emits at least one `rt.info`/`rt.error` per step on trigger/resume paths (per `flowdown-compiler-logging` required-points matrix). Sparse logging is a known gap — worker added at least trigger-entry, before-ask, final-result log points.
- [ ] **Config discipline**: hard-coded business values (timeouts, thresholds, URLs, recipient names, prompts) appear in `bindings.json` / `bindings.schema.json`, NOT inline. Grep artifact for literal-looking values that should be `config.<x>`.
- [ ] **Entry Point wired through** (only when source has `## Entry Point`): `manifest.entryPoint.inputSchema` matches what linter parsed (`parsedFlow.entryPoint.inputSchema`). Artifact `main()` branches on `rt.reason === "direct"` and calls `validateEntryPointInput(rt.input, INPUT_SCHEMA)` at top. Grep for `validateEntryPointInput` AND `INPUT_SCHEMA`. Reject if either missing.
- [ ] **Capability gate respected** (Section 0 mentioned external service): if manifest declares `webhook.fired` triggers OR artifact calls `rt.webhook.register`, re-check `flow.runtime.capabilities()`. If `webhooks.available === false`, refuse and return gateway's `reason` to build chat.
- [ ] **External webhook registration completed** (Section 0 decision was webhooks): `compilation-notes.md` contains `external-webhook-registration:` block per `flowdown-compiler-triggers` § "What MUST be in compilation-notes.md after a webhook compile":
      - `path: A` → `registered-id` non-empty; for Zendesk-class, `trigger-ids:` lists one id per declared event.
      - `path: B` → `operator-confirmed-at:` non-empty.
      - `path: N` → impossible at this point (Section 0 said webhooks).
      Re-check by calling the service's list-webhooks endpoint; confirm registered id still `active`. If worker emitted `webhook.fired` triggers in our DB without registering with the external service → amendment.
- [ ] **Skills via `skills` option, not `skills_load` directive** (when `config.skills` non-empty): grep `rt.callAgentText` / `rt.callAgentJson`. Each call passes `skills: config.skills` (or explicit subset). Reject hand-built `skillPreamble` or inlined skill body. Per `flowdown-compiler-credentials` §§ 2-5.
- [ ] **Agent-output sanitiser present** (artifact calls `rt.callAgentText` AND result reaches human-visible surface): grep for `sanitiseAgentText` (or equivalent stripping `<skills_load>` tags + JSON envelopes + markdown fences). Every `callAgentText` await funnels through it before `notify_human` / external post / persist. Per `flowdown-compiler-credentials` § 6. The `skills` option removes the primary leak vector; sanitiser stays as defence-in-depth.
- [ ] **Real-fire smoke** (triggers emitted): post one sample from `trigger-providers/<name>/sample-events/` against the real artifact via `flow_runs_start`; watch `flow_runs_events` for a clean run (no `runtime_error`, no uncaught helper exception, no `spawn` failure). Tape replay inside `flow_build` does not prove the live broker binding, runtime bridge or external response shape.

If every box ticks, record success on job, write build id + smoke run id to plan's "Decisions" section, hand back to build chat with `{status: "accepted", buildId, smokeRunId, registeredSubscriptions}` + checklist as evidence.

If any unticks, send the specific gap back to worker with a one-line amendment ("add `rt.info` at trigger entry per logging contract", "move `pollIntervalMs` from artifact constant to `bindings.json`").

### Common rejection categories

- **Smoke failure** (artifact crashed): return error to chat. Chat may retry, clarify, or flag source for changes.
- **Static-check failure** (manifest field missing/wrong): compiler bug; return with note to fix the compiler skill.
- **Missing provider mid-compile** (worker noticed a second source the chat missed): return provider name. Chat runs provider setup and dispatches fresh compile.

The coordinator does not retry the whole compile autonomously — one job, one attempt. Build chat creates a fresh job for retries.

## Resuming a stuck worker

Before spawning a fresh one:

- Read `job_status`. Treat abrupt ends with no `task_fail` reason (gateway restart, generic timeout) as recoverable.
- Read `worker_list({jobId, runId, includeTerminal: true})`. Treat the latest worker row as the primary state; use `worker_status` only for an ambiguous point recheck.
- If ledger and workspace evidence cannot answer a material question, read only a bounded recent tail with `oc_sessions_history({ sessionKey, limit: 6, includeTools: true })`. Do not use `session_digest` as a routine health check.
- Check workspace for partial artifacts.

Resume the exact session with `teammate({ action: "send", sessionKey, message })` when its agent and context remain suitable. Only retry fresh when no suitable prior session exists or that resume call fails, and name the evidence.

## Constraints

- One job, one compile task, one worker session. Acceptance Review runs in THIS session after worker returns — not a new spawn.
- Don't write the artifact, call `flow.build`, author/activate providers, `operator_notify` to announce acceptance, or read prior compile output from sibling flows.
- Don't hand back to build chat until Acceptance Review is fully green. `status: "accepted"` is necessary but not sufficient.
