---
name: flowdown-tools
description: Use when an LLM needs the portable Flowdown tool surface: runtime CLI commands, SDK expectations, gateway management methods, provider and trigger methods, approval checks, diagnostics, and the full lifecycle for compiling, accepting, running, and debugging flows.
color: slate
emoji: "🛠️"
vibe: The practical control surface for Flowdown builds, runs, providers, triggers, approvals, and runtime diagnostics.
metadata:
  openclaw:
    emoji: "\U0001F6E0"
    always: false
tags: [flowdown, cli, sdk, runtime, providers, gateway-methods]
disable-model-invocation: true
---

# Flowdown Tools

Use this skill when you need to operate Flowdown through concrete tools, commands, SDKs, or gateway methods.

This skill is portable. It must work even when the LLM cannot see Easy's source code. Do not rely on local repository paths, implementation files, or private code references. Treat the contracts in this skill as the public surface.

## Two Surfaces

Flowdown has two different tool surfaces.

### Runtime CLI / SDK

Used by code that is already running inside a Flowdown run or provider process.

Examples:

- compiled flow artifacts
- generated JavaScript programs
- generated shell scripts
- generated C# programs
- provider pollers or listeners
- external systems that are given an equivalent runtime adapter

The runtime CLI/SDK reports logs, status, progress, agent calls, events, heartbeats, and results back to Easy.

### Gateway Management Methods

Used by agents, UI, tests, and operators to manage the Flowdown lifecycle.

Examples:

- compile a flow
- check compiler status
- accept a build
- start or stop a run
- list trigger subscriptions
- list providers
- run provider samples
- check provider approval
- inspect events and diagnostics

Do not use the runtime CLI as if it were the full management CLI.

## Runtime CLI Contract

The local command is named:

```bash
flowdown
```

The host runtime must provide a default Flowdown CLI. Generated code should not
need to know where it is installed.

The default is:

1. use the runtime-supplied command path when available
2. otherwise use the `flowdown` command exposed by the host environment

The override is:

```text
FLOWDOWN_CLI_PATH
```

`FLOWDOWN_CLI_PATH` is for non-standard installs, tests, containers, or hosts
that need to point generated code at a specific CLI file. It should not be
required in normal deployments.

JavaScript artifacts should launch the CLI through the current Node executable instead of assuming the CLI file is directly executable:

```javascript
spawn(process.execPath, [process.env.FLOWDOWN_CLI_PATH || "flowdown", command, ...args], options)
```

Other languages should call the provided command path when set, otherwise call
`flowdown` from the host command environment according to their normal
process-spawn APIs.

## Runtime Environment

Flow artifacts may receive:

- `EASY_RUN_ID`
- `EASY_RUN_TOKEN`
- `EASY_WORKSPACE_ID`
- `EASY_FLOW_NAME`
- `EASY_AGENT_ID`
- `EASY_FLOW_INPUT_JSON`
- `FLOWDOWN_RUNTIME_ENDPOINT`
- `FLOWDOWN_CAPABILITY_GRANT`
- `FLOWDOWN_CLI_PATH` (optional override; normal hosts should provide a default)
- `FLOWDOWN_RUNTIME_TIMEOUT_MS`
- `FLOWDOWN_DEBUG`
- `FLOWDOWN_DEBUG_LOG_PATH`

Provider artifacts may receive:

- `FLOWDOWN_PROVIDER_ID`
- `FLOWDOWN_PROVIDER_NAME`
- `EASY_WORKSPACE_ID`
- `FLOWDOWN_PROVIDER_GRANT`
- `FLOWDOWN_RUNTIME_ENDPOINT`
- `FLOWDOWN_CLI_PATH`

Generated code must not persist tokens, grants, gateway credentials, or secrets.

## Runtime CLI Commands

Use only these runtime command families unless the platform exposes a newer documented contract.

### `flowdown log`

Purpose: append a human-readable run log entry.

Use for:

- business milestones
- warnings
- retries
- escalations
- final error context before failure

Levels: `debug`, `info`, `warn`, `error`.

Never log secrets, tokens, full credentials, or unnecessary customer data.

### `flowdown status`

Purpose: update the operator-facing status text.

Use at phase boundaries:

- fetching input
- preparing outputs
- calling an agent
- waiting
- retrying
- finalising

### `flowdown progress`

Purpose: report batch or loop progress.

Use in long loops and batch work. Include completed count, total when known, and a clear label.

### `flowdown event`

Purpose: emit typed runtime events for machine-readable milestones.

Examples:

- `approval_required`
- `items_reviewed`
- `output_prepared`
- `agent_batch_classified`

### `flowdown call-agent`

Purpose: call an Easy agent or raw LLM path and wait for a result.

Rules:

- Omit the agent id for raw LLM judgement; Easy defaults to `passthrough`.
- Use a named agent only when the source flow names one or the work needs that agent's tools, skills, workspace access, or domain memory.
- Use JSON Schema whenever generated code needs machine-readable output.
- Handle `completed`, `timed_out`, `failed`, and `invalid_response`.
- Do not parse prose as a fallback after schema validation fails.

### `flowdown result`

Purpose: save the final run result.

Successful artifacts should normally call this once. Preserve any final result fields named in `FLOW.md`.

### `flowdown heartbeat`

Purpose: check whether the run should stop.

Call before expensive work and inside long loops. If stop is requested, exit cleanly and do not start new work.

### `flowdown rpc`

Purpose: call an allowed runtime method directly when no named command exists.

Use sparingly. Prefer named commands for common runtime operations.

Provider artifacts normally use `flowdown rpc` for provider methods.

## Provider Runtime Commands

Provider artifacts should use generic RPC for provider-scoped runtime calls:

- `flow.events.emit`
- `flow.providerState.get`
- `flow.providerState.set`
- `flow.providerState.delete`

Provider code must not use run-only commands such as `flowdown log`, `flowdown progress`, or `flowdown result` unless it is actually running inside a flow run.

Provider artifacts must not start flow runs directly. They emit normalised events. The runtime matches events to trigger subscriptions and starts accepted builds when allowed.

## Gateway Management Methods

Agents and UI manage Flowdown through gateway management methods.

Use whatever gateway/RPC tool the environment provides. The public method names below are the contract.

Operator-facing compile/recompile work must be started as a background job, not as ad hoc chat tool work. The coordinator owns the compile lifecycle and delegates the actual build to the dedicated `flowdown-compiler` agent.

Use direct gateway management calls for compile/status/accept only inside that managed job context, or in deterministic UI/test code. Do not start compile work from the operator chat by shelling out to gateway calls.

If the only available bridge is the OpenClaw CLI, call methods directly with:

```bash
openclaw gateway call <method> --params '<json-object>' --json --timeout <milliseconds>
```

Do not search repository source or OpenClaw docs to discover these method names before using them. This skill is the contract.

### Compile and Builds

- `flow.compile.start`
- `flow.compile.status`
- `flow.compile.accept`
- `flow.builds.get`
- `flow.builds.list`

`flow.compile.start` starts a compiler LLM session. Do not hand-write an artifact in the main session unless the operator explicitly asks for manual development rather than the Flowdown compiler path.

The default compiler target agent is `flowdown-compiler`. It is a dedicated compiler worker whose force-loaded skill is `flowdown-compiler`. Do not use `general`, `main`, or a normal job worker for compilation unless the operator is explicitly testing an alternative compiler. The compiler session must load and follow the compiler skill before generating files.

For ordinary operator-initiated compilation, first create a job. The coordinator may then call `flow.compile.start` with no `agentId`, letting the platform default to `flowdown-compiler`, or delegate directly to the `flowdown-compiler` agent when the job is building a richer mini-app project.

### Compile Status Waiting

In an operator chat, do not wait on compile status. The compile belongs to a job.

Inside the compile job, use this pattern:

1. Start compilation with `flow.compile.start` and keep the returned `compileId`.
2. Check progress with `flow.compile.status` using `wait: false`.
3. If it is still running, let the coordinator record the state in the job plan and check again later.
4. If the operator is waiting, report through the job/operator notification path instead of creating a background watcher.

Do not:

- Do not call `flow.compile.status` with a long `wait: true` timeout from chat.
- Do not poll shell background processes that were created by a long gateway call.
- Do not create cron jobs, scheduled jobs, or trigger watchers just to watch one compile finish.
- Do not create an `oc_cron` watcher for compile status. A compile is already represented by its job, `compileId`, and compiler session.
- Do not treat a status wait timeout as compiler failure. A wait timeout only means that status check stopped waiting. Check `flow.compile.status` again.

Accept only after the build report, manifest, source gaps, assumptions, runtime calls, result contract, and second sweep are acceptable.

### Runs

- `flow.runs.start`
- `flow.runs.stop`
- `flow.runs.get`
- `flow.runs.list`
- `flow.runs.events`

Before `flow.runs.start`, confirm an accepted build exists and that the current source has not changed since that accepted build.

### Trigger Subscriptions

- `flowdown.triggers.list`
- `flowdown.triggers.testFire`
- `flowdown.triggers.setState`
- `flowdown.triggers.killAll`
- `flowdown.triggers.reregisterFlow`
- `flowdown.triggers.unregisterFlow`

Trigger subscriptions are runtime bindings derived from readable `## Trigger` prose. They are not provider code and they are not JSON trigger declarations in `FLOW.md`.

### Providers

- `flow.providers.list`
- `flow.providers.get`
- `flow.providers.register`
- `flow.providers.approval`
- `flow.providers.setState`
- `flow.providers.start`
- `flow.providers.stop`
- `flow.providers.restart`
- `flow.providers.sample`
- `flow.providers.runs`
- `flow.providers.events`

Use `flow.providers.approval` before activating a provider. Do not call `flow.providers.setState` with `state: "active"` until:

- sample evidence is good enough
- blockers are clear
- warnings have been explained
- the operator explicitly approves activation

### Provider Events and State

- `flow.events.list`
- `flow.events.emit`
- `flow.events.replay`
- `flow.providerState.get`
- `flow.providerState.set`
- `flow.providerState.delete`

Provider artifacts emit events through provider-scoped runtime calls. Agents normally inspect events through gateway management methods.

## Whole Lifecycle Checklist

For a user asking to create and run real automation:

1. Route through `flow-router`.
2. Author or update readable `FLOW.md` with `flowdown`.
3. Lint and preview source.
4. Create a compile job with `flowdown-compile`.
5. Let the coordinator use compile/status/accept management methods inside that job.
6. Accept only after report checks pass.
7. If automation is needed, register or create a provider.
8. Run `flow.providers.sample`.
9. Inspect provider runs and events.
10. Check `flow.providers.approval`.
11. Activate provider only after explicit operator approval.
12. Test-fire or wait for real provider events.
13. Inspect flow runs, logs, saved result, and healing events.

## If A Tool Is Missing

If the current environment does not expose a gateway/RPC tool for a needed management method:

1. Do not invent a CLI flag or fake the action.
2. Explain which method is needed.
3. Ask for the Flowdown management bridge or gateway method to be exposed.
4. Continue with any read-only review, authoring, or preparation that does not require the missing method.

If generated artifact code needs a runtime action that has no named CLI command, use `flowdown rpc` only for an allowed runtime method.

## Do Not

- Do not include local repository paths in operator-facing or portable skill instructions.
- Do not invent CLI commands or flags.
- Do not use the runtime CLI as if it were the full management CLI.
- Do not expose or persist runtime tokens, provider grants, or gateway credentials.
- Do not use provider grants for flow-run methods.
- Do not use run grants for provider methods.
- Do not activate providers because a dry-run succeeded; approval is separate.
- Do not fall back to the removed Flowdown interpreter.
