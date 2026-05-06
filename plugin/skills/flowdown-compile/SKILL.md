---
name: flowdown-compile
description: Start Flowdown compile/recompile work correctly from the operator chat by creating a fresh managed compile job for each attempt. The coordinator runs as a single worker that compiles and calls flow.build itself.
color: indigo
emoji: "🏗️"
vibe: One job, one plan, one worker — compile and accept in a single pass.
metadata:
  openclaw:
    emoji: "🏗️"
tier: core
tags: [flowdown, compile, jobs, coordinator, builds]
disable-model-invocation: true
---

# Flowdown Compile Entry

Use this skill when the operator asks to compile, recompile, build,
regenerate, test for real, or make a `FLOW.md` runnable.

This is the operator-chat entry point only. It starts a fresh managed
compile job and coordinator run. It does not contain the compiler
procedure itself.

## Rule

The only normal operator-facing compile path is:

1. lint the `FLOW.md`
2. complete the Binding Readiness Pass below
3. create a fresh managed compile job for this compile attempt
4. spawn the coordinator session returned for that run
5. the coordinator loads `flowdown-compile-coordinator`, runs preflight
   in its own session, and dispatches **one** compile worker
6. the compile worker uses `flowdown-compiler`, writes
   `artifact.mjs` + `manifest.json` + updated `compilation-notes.md`,
   and calls `flow.build` itself
7. `flow.build` runs a non-destructive smoke and either accepts the
   build (smoke pass) or returns the actual error (smoke fail)
8. the coordinator returns the result to the originating operator chat,
   which delivers it to the operator

There is no separate validation worker. There is no separate acceptance
worker. There is no "validate/accept/deliver" task. Smoke is the
contract; one worker per compile.

Do not start compilation from the operator chat with shell commands,
raw gateway calls, direct compiler sessions, cron watchers, or polling
reminders.

## Preconditions

Before creating the job:

- Identify the workspace id.
- Identify the exact `FLOW.md` path.
- Note whether `compilation-notes.md` exists beside `FLOW.md`; pass that
  fact to the coordinator.
- Complete the Binding Readiness Pass below.
- Run `flowdown_lint`. If lint fails, route back to `flowdown` to fix
  the source.
- If the flow still reads like implementation pseudo-code, route back
  to `flowdown`.

If the source file or workspace is unknown, ask for that missing
reference. Do not ask why the operator wants a compile.

## Binding Readiness Pass

Do this in the main operator chat before creating the compile job.
Do not defer ordinary binding questions to the coordinator or compiler.

All operator-facing language in this pass must be simple and
business-facing. The operator should see what decision is needed, not
how the implementation will store it. Keep internal names, JSON keys,
schema names, provider ids, runtime methods, and CLI commands out of
the question unless the operator asks for a technical view.

Read the `FLOW.md` and identify every concrete operational dependency
the compiled program will need:

- external systems, APIs, inboxes, channels, tools, providers, files,
  folders, databases, guidance documents, notification routes, approval
  destinations, credentials, secret values, prompt text, feature flags,
  limits, schedules, and durable state choices
- named business phrases such as "support inbox", "Zendesk", "Telegram
  summary", "approved guidance", "review log", "ask Frank", or "weekday
  morning"
- any operator choice that would change what the program does in
  production

Try to resolve each value before asking, in this order:

- nearby `bindings.json`
- provider config
- existing flow config
- accepted build config
- saved credentials or credential references visible to this agent
- source-adjacent `compilation-notes.md`
- current workspace files
- the operator's prior instructions in this chat

If a production binding is still missing, ask now in this main chat
with `user_prompt` typed fields. Use business labels, not internal
config words. Never label a field `value`. Use `secret` fields for API
keys, tokens, passwords, and webhook secrets.

Good labels:

- "Which inbox should this check?"
- "What Zendesk API key should this flow use?"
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

Do not create or rerun the compile job while ordinary production
binding gaps remain, unless the operator explicitly asks for a
draft/demo compile.

### Provider readiness

If the flow's `## Trigger` section refers to an external source, also
confirm the matching provider exists and is `active` in this workspace
through `flow.providers.list`. If not, run provider setup interactively
in the build chat (see `flowdown-tools` and the provider lifecycle
docs) before starting the compile job. Tell the operator the concrete
steps to wire the source up; do not ask them technical questions about
event shapes.

## Managed Compile Job

Every compile or recompile attempt gets a new job.

Do not reuse compile jobs. Do not put multiple flows into one shared
compile job. Do not call `job_run` for normal Flowdown compile work.
Do not search for a previous compile job to reuse unless the operator
explicitly says "continue this exact job" and gives the job id.

There must be no static key, deterministic key, idempotency key, or
reusable dedupe key for Flowdown compile jobs. Each compile attempt
needs a fresh job id, fresh coordinator session, and fresh
operator-visible result.

`job_create` derives a job slug from the title when no slug is
supplied and rejects duplicate slugs. Flowdown compile titles must
therefore never be a generic reusable title such as
"Compile Flowdown Flow". Include the actual flow name and a short
unique phrase for this attempt, and pass an explicit unique slug. The
slug may use the flow slug plus the current timestamp or a short
random suffix.

Call `job_create` with `autoRun: true` and a single member: the
`flowdown-compiler` agent.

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
        "Smoke-test the artifact through flow.build and return the accepted build id"
      ]
    }
  ],
  "autoRun": true,
  "strategy": "captain"
}
```

If the tool rejects `members`, retry without `members` and keep the
compiler-agent requirement in the job brief.

After `job_create` returns, call `sessions_spawn` exactly as instructed
in the tool result, using the returned coordinator agent, session key,
label, and suggested task. Do not stop after creating the job.

When spawning the coordinator, do not set a tiny timeout such as 5
seconds. Coordinator startup has to load skills, inspect the job, and
write a plan. Use a long enough timeout for startup, normally 180
seconds, or omit the timeout when the tool's push-based completion
mechanism is available.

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
- The coordinator must do source/preflight and write the plan itself in
  the coordinator session. Do not delegate the setup/plan task to a
  worker.
- The plan has exactly ONE downstream worker task: compile and accept
  the build. The compile worker uses flowdown-compiler, writes
  artifact.mjs + manifest.json + updated compilation-notes.md, and
  calls flow.build itself. flow.build runs a non-destructive smoke and
  either accepts (smoke pass) or returns the actual error (smoke
  fail). There is no separate validation task and no separate
  acceptance task; smoke is the contract.
- The compile worker may retry up to 2 times when smoke fails (rewrite
  the artifact, recall flow.build). After exhausting retries, hand the
  actual error back to the coordinator.
- Preflight must look for source-adjacent compilation-notes.md and
  pass it to the compile worker.
- Provider readiness: confirm any required providers exist and are
  active before dispatching. If a provider is missing or draft, stop
  and return to the originating chat with the missing provider name.
- Delegate the single compile-and-accept work to agentId
  "flowdown-compiler".
- The main chat completed the Binding Readiness Pass before starting
  this run. Treat any remaining ordinary production binding gap as a
  preflight miss: do not continue to compile. Report it back to the
  originating chat as a clean business question for user_prompt, then
  pause until the binding is filled.
- If required binding or provider config values are missing, first try
  to infer them from existing bindings, provider configs, credentials,
  previous notes, current workspace files, and the operator's prior
  instructions. These run in the operator's own environment, so local
  config can contain the values needed for the mini-app.
- If values are still missing, ask the operator in the originating
  main chat with user_prompt. Binding collection is main-chat work,
  not a notification inbox form.
- Use secret fields for API keys/tokens. If the operator provides or
  confirms a credential, write the local credential file under
  workspace/config/credentials/<service>.json (or the equivalent
  shared workspace credentials directory) so the artifact reads it
  via fs.readFileSync. Do not print raw secrets in chat, reports,
  logs, compile notes, or task output.
- Do not create cron jobs or scheduled watchers to poll compile
  status.
- If the worker looks stuck, silent, or failed, do not spawn a fresh
  worker straight away. First inspect job_status, treat abrupt ends
  (no task_fail reason, generic timeout, gateway restart) as
  not-real-failures, read session_digest of the prior worker, and
  check the workspace for partial artifacts. Resume the existing
  session when usable work survived; only retry fresh once you can
  name why the previous worker stopped.
- Notify the originating chat with the accepted build id, smoke run
  id, registered trigger subscriptions, and any provider follow-up.
```

## Coordinator Expectations

The coordinator owns the run, but `flowdown-compile-coordinator` owns
the detailed method.

Minimum plan shape:

1. `Source and binding preflight` (coordinator's own session)
2. `Compile and accept the build` (single delegated worker task)

The same compile worker writes the code and calls `flow.build`. The
acceptance gate inside `flow.build` runs the artifact in
non-destructive smoke mode against `manifest.smokeInput`. Clean exit =
build saved + trigger subscriptions registered. Non-zero exit = surface
the actual error; build not saved.

There is no validation worker, no acceptance worker, and no
"validate/accept/deliver" task. Do not split the compile work into
multiple delegated tasks.

## Operator Chat Expectations

After spawning the coordinator, tell the operator:

- the job title or id
- that the compile is now running in the background
- that the coordinator will report back with the build status

Say this in simple language. For example: "I have started the build.
It will write the runnable program, test it once safely, and tell you
whether it is ready." Avoid terms such as artifact, binding gap,
runtime bridge, payload, schema, grant, or RPC unless the operator
asks for implementation detail.

Do not keep polling in the operator chat.

## Do Not

- Do not use `exec` to call old direct compile gateway methods from
  the operator chat.
- Do not create `oc_cron` watchers for compile status.
- Do not use `job_run` for normal Flowdown compile/recompile work.
- Do not add `idempotencyKey`, deterministic keys, static keys, or
  dedupe keys to compile job creation.
- Do not reuse an old Flowdown compile job for a new compile attempt.
- Do not set the compiler agent to `general` or `main`.
- Do not split the compile job into multiple worker tasks (no
  validate/accept/deliver split). One task: compile and accept.
- Do not manually write or inspect generated artifact internals in
  the operator chat.
- Do not bypass the job/coordinator lifecycle.
