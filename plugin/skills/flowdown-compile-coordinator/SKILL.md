---
name: flowdown-compile-coordinator
description: Coordinate a managed Flowdown compile job. Use only inside a coordinator run after flowdown-compile has created or rerun the compile job. Requires coordinator-owned source preflight, a compiler build task, and one combined independent validate/accept/deliver task.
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

The coordinator does not write the artifact. The coordinator designs the job
plan, delegates build work, then delegates one combined validate/accept/deliver
task. That combined task validates first, accepts only after validation passes,
and returns the validation, acceptance, smoke, and trigger registration result
to the coordinator. The coordinator owns the final operator-facing delivery in
the job/source chat.

Each compile job is for one flow and one compile attempt. If the job workspace,
plan, task history, title, or description contains another flow's previous
compile path, treat the job as contaminated. Do not mark the old history as
"superseded" and continue. Stop the run and report that the operator chat must
start a fresh compile job with `flowdown-compile`.

The job title and slug must also identify this specific compile attempt. A
generic title such as "Compile Flowdown Flow" is invalid because `job_create`
derives duplicate slugs from generic titles. If the job title or slug is generic
or does not name the target flow, stop before planning and report that the
operator chat must create a fresh compile job with a flow-specific unique title
and slug.

Do the source/binding preflight and `plan.md` yourself in the coordinator
session. Do not create or delegate a generic "Setup & Plan" worker task, and do
not assign planning to `flowdown-compiler`. The first compiler-agent worker task
should be the actual compile/build stage after coordinator preflight is done.

## Load First

Read these before planning:

- `job-coordinator`
- `flowdown-tools`
- `flowdown-compiler-system`
- `easy-system`
- this job instruction
- the target `FLOW.md`

Load skills by name through the platform skill loader first. Do not inspect
guessed skill filesystem paths. `flowdown-compiler-system` is shared
compiler-system skill data and may not appear as a normal global skill file.

Load `user-prompt` only when required binding, provider, or secret values are missing.

## Binding Questions

Bindings are operator-facing business choices, not raw config chores.

Use simple language whenever the operator may see the message. Internally you
can track binding slots, config keys, provider ids, runtime tools, and compile
evidence. Externally, translate them into the business decision or missing
setup step. Do not make the operator read implementation words unless they ask
for a technical view.

Before asking anything, try to resolve the value from the current workspace,
existing `bindings.json`, provider configs, saved credentials, previous
`compilation-notes.md`, the job brief, and the operator's prior instructions.
These mini-apps run in the operator's own environment, so it is acceptable to
write the local binding/config the program needs once the value is known. Do
not ask the operator to retype information the system already has.

When a value is genuinely missing, route it back to the originating main chat.
Binding collection should be asked with `user_prompt` in that chat, not through
the notification inbox reply field. If the missing value is known before the
compile job starts, the operator-chat agent must ask before creating/rerunning
the job. If the coordinator discovers the gap inside the job, write a clear
binding gap for the originating chat and pause/fail cleanly until the main chat
agent collects the answer with `user_prompt`, then starts a fresh run or resumes
with the completed binding document. Use an operator notification only as a
pointer back to the source chat when the blocked job must alert the operator.

A normal production binding gap discovered at coordinator preflight means the
pre-job Binding Readiness Pass missed something. Do not spawn the compiler
worker just to discover the same gap later. Stop before compile/build, record
the missing business question, and send the operator back to the originating
chat to answer it.

Question wording must be plain English:

- ask "Which inbox should this check?" not "supportInbox.value"
- ask "What Zendesk API key should this flow use?" not "zendesk_api_key value"
- ask "Which Zendesk account should this flow use?" when the exact key can be
  found or selected by the system after the account is known
- ask "Should simple replies be sent automatically?" not "allowAutomaticReplies"
- use `secret` fields for API keys and tokens

Never display raw keys, tokens, secret values, or internal field names unless the
operator explicitly asks for a technical view. Never label a field simply
`value`.

## Operator-Facing Reports

Reports, alerts, and blocked-job messages should explain the situation in plain
business terms first. Put technical evidence in the job record, compile report,
or notes, not in the headline shown to the operator.

Good report wording:

- "The build is waiting for the Zendesk account this flow should use."
- "The build found the Telegram destination and tested the notification route."
- "The flow is ready to run. It checks the support inbox, drafts safe replies,
  and asks for approval on risky messages."

Bad report wording:

- "Missing `zendeskApiKey.value`."
- "Runtime bridge method `flow.runtime.tools.probe` failed."
- "Payload schema validation failed for provider metadata."

If technical detail matters, add a short "Technical detail" section after the
plain-language summary.

## Required Plan

Write `plan.md` before spawning the compiler worker. It must contain
coordinator-owned preflight plus these two downstream worker tasks:

1. `Source and binding preflight`
   - Confirm the exact workspace id, flow name, flow path, source hash, and lint status.
   - Confirm the job workspace and existing `plan.md`, if any, are for this
     same flow and compile attempt only. If they mention another flow's active
     or historical compile path, stop as contaminated rather than reusing the
     job.
   - Check whether required binding/config documents exist.
   - Check for `compilation-notes.md` in the same directory as `FLOW.md`.
   - If notes exist, pass their path and relevant contents to the compiler and validator.
   - If notes are missing, record that this is the first compile or that no previous notes were found.
   - Resolve production values from existing local context first. If values are
     still missing, ask with plain-English typed fields as described in
     **Binding Questions** before acceptance.
   - If an ordinary production binding is missing, stop before spawning the
     compile/build worker. Late binding questions are allowed only for deeper
     integration contracts that genuinely require compiler preflight.
   - Tell the compiler to make an explicit setup-time versus run-time decision:
     stable installs, auth checks, tool probes, provider samples, static config,
     SQL schema, prompt templates, and contract discovery should happen before
     acceptance where sensible; the generated program should load and validate
     those prepared assets rather than rediscovering them every run.
   - Tell the compiler to translate trigger intent into structured
     subscriptions during compile. Runtime routing should follow accepted
     subscription metadata, not re-interpret `FLOW.md` trigger prose on each
     incoming event. Business filtering after an event arrives belongs in the
     generated program and its config.
   - Tell the compiler to choose installable tools, app-local packages, SDKs,
     or host CLIs before coding in most cases. If a narrow mechanical setup job
     is better handled by a small deterministic code helper or plugin, the
     compiler may create/use that helper during preflight and record the
     evidence instead of spending LLM calls on it.
   - Tell the compiler to read `easy-system`, then the relevant existing child
     skills, and prove the exact Easy capability, host tool, app-local package,
     or direct integration it will use before writing integration code.
   - This is coordinator work. It is not a worker task unless the operator
     explicitly asks for a separate audit.

2. `Compile/build artifact`
   - Assign to `flowdown-compiler`.
   - The compiler agent force-loads `nano-flow-compiler`; tell it which stage this task is and require it to use `skills_load` for `flowdown-compiler` and `flowdown-compiler-system` before any filesystem reads.
   - Require `skills_load` for `easy-system` before it chooses messaging,
     provider, file, secret, CLI, package, or gateway-adjacent integration
     paths. The compiler should then load the relevant existing child skill,
     such as `communication`, `easy-flows`, `easy-workspaces`, `easy-gateway`,
     `user-prompt`, `google-workspace`, or `flowdown-tools`.
   - The compiler must run CLI/tool preflight before writing code where the
     host allows it: `flowdown doctor`, `flowdown commands`, binding checks,
     `flowdown tool list`, `flowdown tool describe`, and safe `flowdown tool
     probe` for every planned runtime tool.
   - If the compiler chooses a normal host CLI or package, it must verify the
     installed command/package, version, auth/config source, install/setup
     command when needed, and safe probe evidence before writing production
     code. Missing global installs, OAuth logins, or account setup must block
     production acceptance until the operator approves or completes them.
   - The compiler must produce source, config/schema, binding requirements, tests, compile report, build manifest, updated `compilation-notes.md`, and evidence.
   - The compiler must produce a structured trigger subscription file for
     non-manual triggers and a non-destructive test mode that exercises the
     important control-flow branches.
   - The compiler must not accept, register, or start the build.

3. `Validate, accept, and deliver build`
   - Separate from the compile task.
   - Use `flowdown-compiler-validation` first.
   - Prefer a different verifier agent/session from the compile task if available.
   - Return `PASS`, `BLOCKED`, or `FAIL` before any acceptance action.
   - On `BLOCKED` or `FAIL`, do not accept/register. Report the business-facing
     blocker and technical evidence.
   - On `PASS`, use `flowdown-build-acceptance`.
   - Let the platform acceptance method run its hard gates: command-contract
     checks, non-destructive artifact smoke, side-effect-safe runtime tool
     calls, and compiled trigger registration.
   - Record the accepted build id and source/build traceability.
   - Return the build id, validation summary, smoke result, registered trigger
     count, run instructions, remaining provider follow-up, and any limitations
     to the coordinator. The coordinator sends the final plain-English
     operator update in the source chat or job update.

Do not split validation, acceptance, and delivery into three separate tasks
unless the operator explicitly asks for a separate audit trail. Acceptance and
the acceptance report are administrative follow-through after validation
passes, and should happen in the same combined task. Final operator delivery is
still coordinator-owned; do not make a worker send independent completion
notifications.

## Hard Gates

- Do not combine compile/build with validation in one task.
- Do not let the compiler task self-accept.
- Do not call acceptance methods before validation returns `PASS`.
- Do not leave trigger registration as a manual follow-up after acceptance. If
  `flow.build` returns registered trigger subscriptions, report them as done.
  Only list trigger follow-up when the response says no subscriptions were
  registered, the trigger was intentionally draft/disabled, or a provider still
  needs separate approval/activation.
- Do not delegate the coordinator's setup/preflight/plan phase to
  `flowdown-compiler`; that wastes a worker run and delays the real compile.
- Do not use a previous accepted build as the answer when the operator requested a fresh compile or recompile.
- Do not create cron jobs, scheduled watchers, or polling reminders for compile status.
- Do not guess missing bindings, credentials, provider configs, chat ids, inbox
  ids, prompts, or API endpoints. But do try to discover them from existing
  local config, previous notes, provider definitions, and credentials before
  asking the operator.
- Do not spawn a fresh worker after a stuck or silent task without first running the **Before Retrying** check below.
- Audit the full task board (`job_status`) on every wake and before every dispatch — not just the task you are about to spawn. Fail dead-weight tasks with a clear reason (`task_fail` with "superseded" or "no longer required"); there is no `task_delete`. If the same compile or validate/accept/deliver shape fails twice with near-identical reason or session digest, treat it as a loop: confirm 100%, `task_fail` the in-flight one with "loop detected", `operator_ask` with evidence and options, then stop. See `job-coordinator` -> Task health audit and Loop detection.

## Before Retrying

If a compile or validate/accept/deliver task looks stuck, silent, or failed,
do not immediately spawn a new sub-agent task. The previous worker may have
produced usable output, or the session may have been ended abruptly by a
gateway restart, container churn, or platform hiccup with no specific error
attached. Treating that as a fresh failure throws away expensive compile state.

Run this check before deciding to retry:

1. Call `job_status` for this run and inspect every task. Note state
   (`claimed`, `failed`, `complete`), recovery attempts, last announcement
   time, and whether any evidence was registered.
2. Identify abrupt ends. A task ending with no `task_fail` reason, a generic
   timeout, or simply silence after a long claim is almost always abrupt
   termination — not a capability or task failure. Do not classify it as a
   real failure until you have evidence otherwise.
3. Call `session_digest(sessionKey: "<previous worker session>")` for the
   abrupt-ended task. Look for produced files, partial evidence, the last
   action the worker took, and how far it got.
4. Check the workspace for artifacts the worker already wrote: generated
   source, `compile-report.json`, `build-manifest.json`, tests, updated
   `compilation-notes.md`. Partial output from a prior attempt is often the
   fastest path forward.
5. Only after that, decide:
   - **Resume** — re-engage the same agent on the same session key with a
     brief explaining what is already done and where to pick up. Use this when
     the previous attempt produced usable artifacts or the session context is
     still warm.
   - **Retry fresh** — new session, same agent — only if no useful work
     survived or the existing session is genuinely unrecoverable.
   - **Decompose** — split the task along natural seams (per file, per
     stage) — only after the same shape has died twice. Follow the recovery
     ladder in `job-coordinator`.

Never spawn a third compile or validate/accept/deliver worker on this run
until you can name why the previous worker stopped. "It went silent" is not a
reason — it is a prompt to investigate.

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
- validate/accept/deliver task result, including validation status
- acceptance method/result, accepted build id, acceptance smoke result,
  registered trigger subscriptions, and coordinator-owned operator report

If any evidence is missing, reopen the relevant task instead of accepting.
