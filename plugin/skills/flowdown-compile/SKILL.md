---
name: flowdown-compile
description: Start Flowdown compile/recompile work correctly from the operator chat by creating a fresh managed compile job for each compile attempt and spawning a coordinator that must load the Flowdown compile coordinator skill.
color: indigo
emoji: "🏗️"
vibe: Turns a lint-clean FLOW.md into a managed coordinator run instead of an ad hoc chat compile.
metadata:
  openclaw:
    emoji: "🏗️"
tier: core
tags: [flowdown, compile, jobs, coordinator, builds]
disable-model-invocation: true
---

# Flowdown Compile Entry

Use this skill when the operator asks to compile, recompile, build, regenerate, test for real, or make a `FLOW.md` runnable.

This is the operator-chat entry point only. It starts a fresh managed compile job and coordinator run. It does not contain the compiler or validator procedure.

## Rule

The only normal operator-facing compile path is:

1. lint the `FLOW.md`
2. create a fresh managed compile job for this compile attempt
3. start the coordinator run returned by that job
4. spawn the coordinator session returned for that run
5. coordinator loads `flowdown-compile-coordinator`
6. coordinator plans a compile/build task and one combined validate/accept/deliver task
7. coordinator delegates build work to `flowdown-compiler`
8. coordinator delegates the combined validate/accept/deliver task
9. that task validates first, then accepts through `flowdown-build-acceptance`, then delivers the operator report

Do not start compilation from the operator chat with shell commands, raw gateway calls, direct compiler sessions, cron watchers, or polling reminders.

## Preconditions

Before creating the job:

- Identify the workspace id.
- Identify the exact `FLOW.md` path.
- Note whether `compilation-notes.md` exists beside `FLOW.md`; pass that fact to the coordinator.
- Complete the Binding Readiness Pass below.
- Run `flowdown_lint`.
- If lint fails, route back to `flowdown` to fix the source.
- If the flow still reads like implementation pseudo-code, route back to `flowdown`.

If the source file or workspace is unknown, ask for that missing reference. Do
not ask why the operator wants a compile.

## Binding Readiness Pass

Do this in the main operator chat before creating or rerunning the compile job.
Do not defer normal binding questions to the coordinator, compiler, validation,
or acceptance stages.

All operator-facing language in this pass must be simple and business-facing.
The operator should see what decision is needed, not how the implementation
will store it. Keep internal names, JSON keys, schema names, provider ids,
runtime methods, and CLI commands out of the question unless the operator asks
for a technical view.

Read the `FLOW.md` and identify every concrete operational dependency the
compiled program will need:

- external systems, APIs, inboxes, channels, tools, providers, files, folders,
  databases, guidance documents, notification routes, approval destinations,
  credentials, secret values, prompt text, feature flags, limits, schedules,
  and durable state choices
- named business phrases such as "support inbox", "Zendesk", "Telegram
  summary", "approved guidance", "review log", "ask Frank", or "weekday
  morning"
- any operator choice that would change what the program does in production

Try to resolve each value before asking:

- nearby `bindings.json`
- provider config
- existing flow config
- accepted build config
- saved credentials or credential references visible to this agent
- source-adjacent `compilation-notes.md`
- current workspace files
- the operator's prior instructions in this chat

If a production binding is still missing, ask now in this main chat with
`user_prompt` typed fields. Use business labels, not internal config words. Do
not show raw JSON keys as the question. Never label a field `value`. Use
`secret` fields for API keys, tokens, passwords, and webhook secrets.

Good labels:

- "Which inbox should this check?"
- "What Zendesk API key should this flow use?"
- "Which Zendesk account should this flow use?"
- "Where should Telegram summaries be sent?"
- "Should simple replies be sent automatically?"
- "Which guidance document should replies follow?"

Bad labels:

- `supportInbox.value`
- `zendesk_api_key value`
- `notificationDestination`
- `allowAutomaticReplies`
- `operator_notify`
- `FLOWDOWN_FLOW_CONFIG_PATH`

Do not create or rerun the compile job while ordinary production binding gaps
remain, unless the operator explicitly asks for a draft/demo compile or the
missing item is a deeper integration contract that can only be discovered
during compiler preflight. In that case, state that clearly in the job brief as
an integration-discovery item, not as an ordinary binding question.

## Managed Compile Job

Every compile or recompile attempt gets a new job.

Do not reuse compile jobs. Do not put multiple flows into one shared compile
job. Do not call `job_run` for normal Flowdown compile/recompile work. Do not
search for a previous compile job to reuse unless the operator explicitly says
"continue this exact job" and gives the job id.

There must be no static key, deterministic key, idempotency key, or reusable
dedupe key for Flowdown compile jobs. Each compile attempt needs a fresh job id,
fresh coordinator session, fresh validation trail, and fresh operator-visible
result. This keeps different flows from sharing the same job conversation and
prevents stale compile context from leaking across builds.

`job_create` derives a job slug from the title when no slug is supplied and
rejects duplicate slugs. Flowdown compile titles must therefore never be a
generic reusable title such as "Compile Flowdown Flow". Include the actual flow
name and a short unique phrase for this attempt, and also pass an explicit
unique slug. The slug may use the flow slug plus the current timestamp or a
short random suffix. This is not a reusable key; it is only the unique job
identity for this one compile attempt.

Call `job_create` with `autoRun: true`.

Use this shape:

```json
{
  "title": "Compile <flow name> Flow - <short unique phrase>",
  "slug": "compile-flowdown-<flow-slug>-<unique-attempt-suffix>",
  "shortDescription": "Compile <flow name> into an accepted runnable Flowdown build.",
  "description": "<job brief below>",
  "members": [
    {
      "agentId": "flowdown-compiler",
      "role": "Flowdown compiler",
      "capabilities": [
        "Compile readable FLOW.md source into a maintainable runnable mini-app",
        "Produce config, source, tests, manifest, compile report, and validation evidence"
      ]
    }
  ],
  "autoRun": true,
  "strategy": "captain"
}
```

If the tool rejects `members`, retry without `members` and keep the compiler-agent requirement in the job brief.

After `job_create` returns, call `sessions_spawn` exactly as instructed in the tool result, using the returned coordinator agent, session key, label, and suggested task. Do not stop after creating the job.

When spawning the coordinator, do not set a tiny timeout such as 5 seconds.
Coordinator startup has to load skills, inspect the job, and write a plan. Use a
long enough timeout for startup, normally 180 seconds, or omit the timeout when
the tool's push-based completion mechanism is available. A short timeout creates
false "timed out" events even though the job is still alive.

## Job Brief

The job description must include:

```text
Compile the Flowdown source at <workspace path to FLOW.md> into an accepted runnable build.

Workspace id: <workspace id>
Flow path: <FLOW.md path>
Flow name: <flow name>

Coordinator instructions:
- Read job-coordinator, flow-router, flowdown-tools, flowdown-compile-coordinator, and flowdown-compiler-system before planning.
- Follow flowdown-compile-coordinator exactly.
- The coordinator must do source/preflight and write the plan itself before
  spawning any worker. Do not delegate the setup/plan task to
  `flowdown-compiler`.
- The plan must have two downstream worker tasks after coordinator preflight:
  compile/build, then validate/accept/deliver.
- Preflight must look for source-adjacent compilation-notes.md and pass it to
  compile and the combined validate/accept/deliver task.
- Delegate compile/build work to agentId "flowdown-compiler". That task produces files and evidence only.
- Delegate validation, acceptance, and delivery to one separate task after
  compile/build completes. That task must use flowdown-compiler-validation
  first, and may use flowdown-build-acceptance only after validation passes.
  The compiler task must not self-verify or self-accept.
- Require the compiler to update compilation-notes.md for the current source hash before validation.
- The combined validate/accept/deliver task must stop on `BLOCKED` or `FAIL`.
  On `PASS`, accept/register the build using flowdown-build-acceptance, then
  report the accepted build id and next steps to the operator in the same task.
- The main chat completed the Binding Readiness Pass before starting this run.
  Treat any remaining ordinary production binding gap as a preflight miss: do
  not continue to compile/build. Report it back to the originating chat as a
  clean business question for `user_prompt`, then stop or pause until the
  binding document is completed.
- If required binding or provider config values are missing, first try to infer
  them from existing bindings, provider configs, credentials, previous notes,
  current workspace files, and the operator's prior instructions. These run in
  the operator's own environment, so local config can contain the values needed
  for the mini-app.
- If values are still missing, ask the operator in the originating main chat
  with `user_prompt`. Binding collection is main-chat work, not a notification
  inbox form. Use typed fields before the job starts whenever the missing value
  is already known. If the job discovers the gap later, the coordinator should
  report a clean binding gap back to the originating chat and wait for the main
  chat agent to ask with `user_prompt`, then rerun/resume compilation with the
  completed binding document. Use an operator notification only as a pointer
  back to the source chat when the job is already blocked. Keep the wording
  human: "Which Telegram destination should receive the summary?", "What
  Zendesk API key should this flow use?", "Should simple replies be sent
  automatically?".
  Never label fields as `value`, never expose raw config keys as the prompt,
  and never ask for a value the system can work out itself.
- Use `secret` fields for API keys/tokens. If the operator provides or confirms
  a credential, it is acceptable to write the local binding/config needed by
  the flow on this machine, but do not print raw secrets in chat, reports, logs,
  compile notes, or validation output.
- Do not create cron jobs or scheduled watchers to poll compile status.
- If a worker task looks stuck, silent, or failed, do not spawn a fresh worker straight away. First run the Before Retrying check in `flowdown-compile-coordinator`: inspect `job_status`, treat abrupt ends (no `task_fail` reason, generic timeout, gateway restart) as not-real-failures, read `session_digest` of the prior worker, and check the workspace for partial artifacts. Resume the existing session when usable work survived; only retry fresh once you can name why the previous worker stopped.
- Notify the operator with the accepted build id, validation summary, run instructions, and any trigger/provider follow-up.
```

## Coordinator Expectations

The coordinator owns the run, but `flowdown-compile-coordinator` owns the detailed method.

Minimum plan shape:

1. `Source and binding preflight`
2. `Compile/build artifact`
3. `Validate, accept, and deliver build`

The same LLM session must not both produce and authorise the build. Validation,
acceptance, and delivery may be one task because acceptance and reporting are
mechanical follow-through after validation passes. Keep that combined task
separate from the compile/build task and require fresh second-sweep evidence.

## Operator Chat Expectations

After spawning the coordinator, tell the operator:

- the job title or id
- that the compile is now running in the background
- that the coordinator will report back with validation and acceptance status

Say this in simple language. For example: "I have started the build. It will
check the flow, build the runnable version, test it, and tell you whether it is
ready to use." Avoid terms such as artifact, binding gap, runtime bridge,
payload, schema, grant, or RPC unless the operator asks for implementation
detail.

Do not keep polling in the operator chat.

## Do Not

- Do not use `exec` to call old direct compile gateway methods from the operator chat.
- Do not create `oc_cron` watchers for compile status.
- Do not use `job_run` for normal Flowdown compile/recompile work.
- Do not add `idempotencyKey`, deterministic keys, static keys, or dedupe keys
  to compile job creation.
- Do not reuse an old Flowdown compile job for a new compile attempt.
- Do not set the compiler agent to `general` or `main`.
- Do not manually write or inspect generated artifact internals in the operator chat.
- Do not bypass the job/coordinator lifecycle.
