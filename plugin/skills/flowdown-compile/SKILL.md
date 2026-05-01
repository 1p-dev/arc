---
name: flowdown-compile
description: Start Flowdown compile/recompile work correctly by creating a background job, spawning the coordinator, and requiring delegation to the dedicated flowdown-compiler agent.
color: indigo
emoji: "🏗️"
vibe: Turns a lint-clean FLOW.md into a managed build job instead of an ad hoc chat compile.
metadata:
  openclaw:
    emoji: "🏗️"
tier: core
tags: [flowdown, compile, jobs, coordinator, builds]
disable-model-invocation: true
---

# Flowdown Compile

Use this skill when the operator asks to compile, recompile, build, regenerate, test for real, or make a `FLOW.md` runnable.

This is specialised build orchestration. Do not do it inside the operator chat.

## Rule

The only normal operator-facing compile path is:

1. lint the `FLOW.md`
2. create a background job
3. spawn the coordinator session returned by `job_create`
4. coordinator delegates build work to `flowdown-compiler`
5. coordinator validates, accepts, and reports the build

Do not start compilation from the operator chat with shell commands, raw gateway calls, direct compiler sessions, cron watchers, or polling reminders.

## Preconditions

Before creating the job:

- Identify the workspace id.
- Identify the exact `FLOW.md` path.
- Run `flowdown_lint`.
- If lint fails, route back to `flowdown` to fix the source.
- If the flow still reads like implementation pseudo-code, route back to `flowdown`.

If the source file or workspace is unknown, ask for that missing reference. Do not ask why the operator wants a compile.

## Create The Job

Call `job_create` with `autoRun: true`.

Use this shape:

```json
{
  "title": "Compile Flowdown flow: <flow name>",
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

## Job Brief

The job description must include:

```text
Compile the Flowdown source at <workspace path to FLOW.md> into an accepted runnable build.

Workspace id: <workspace id>
Flow path: <FLOW.md path>
Flow name: <flow name>

Coordinator instructions:
- Read job-coordinator, flow-router, flowdown-tools, and flowdown-compile before planning.
- Read the FLOW.md and confirm it is lint-clean before any build work.
- Delegate implementation/build work to agentId "flowdown-compiler".
- Tell the compiler agent to read flowdown-compiler first, then plan and build from the FLOW.md.
- The compiler agent must create a real maintainable mini-app, not an opaque prompt wrapper.
- The mini-app must accept JSON config without recompilation.
- The compiler agent must extract binding slots from business phrases in FLOW.md and resolve them from flows/<flow-name>/bindings.json or runtime binding input.
- Required production bindings must be present before the build is accepted; missing bindings go in bindingGaps and prevent acceptance.
- Binding values are strict JSON by default. Any property intended for LLM/agent prompt text must have a name prefixed with "llm:" and must be reported as a prompt binding.
- If required binding or provider config values are missing, the coordinator must load user-prompt and ask the operator with typed fields. Do not ask in loose prose and do not guess values. Secrets must use secret fields, with persistence for long-lived credentials.
- The mini-app must keep source files, config/schema files, and a mini test suite.
- The mini-app must use an app-owned datastore, normally SQLite under FLOWDOWN_APP_DATA_DIR, when durable state is needed.
- The mini-app must use LLM/agent calls only for judgement, reasoning, review, drafting, interpretation, summarisation, or classification.
- The mini-app must favour direct deterministic integrations for IO such as email, files, databases, webhooks, provider events, and notifications.
- For plain LLM judgement with no tools or memory required, use passthrough/default raw LLM rather than a heavier agent.
- Validate generated output against every FLOW.md step, business rule, healing note, trigger intent, final result, and error path.
- Check the compile report, manifest, source hash, step mappings, runtime calls, permissions, bindings, config, persistence, tests, and second sweep.
- Accept the build only after validation passes.
- Do not create cron jobs or scheduled watchers to poll compile status.
- Notify the operator with the accepted build id, validation summary, run instructions, and any trigger/provider follow-up.
```

## Coordinator Expectations

The coordinator owns:

- `plan.md`
- task creation
- delegation to `flowdown-compiler`
- status checks
- validation
- build acceptance
- operator notification

The coordinator may use Flowdown gateway management methods inside the job. That is different from the operator chat using them ad hoc.

## Operator Chat Expectations

After spawning the coordinator, tell the operator:

- the job title or id
- that the compile is now running in the background
- that the coordinator will report back with validation and acceptance status

Do not keep polling in the operator chat.

## Do Not

- Do not use `exec` to call `openclaw gateway call flow.compile.start` from the operator chat.
- Do not create `oc_cron` watchers for compile status.
- Do not set the compiler agent to `general` or `main`.
- Do not manually write or inspect generated artifact internals in the operator chat.
- Do not bypass the job/coordinator lifecycle.
