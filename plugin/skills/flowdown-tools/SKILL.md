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
2. otherwise use the host's default installed CLI path when known
3. otherwise use the `flowdown` command exposed by the host environment

The override is:

```text
FLOWDOWN_CLI_PATH
```

`FLOWDOWN_CLI_PATH` is for non-standard installs, tests, containers, or hosts
that need to point generated code at a specific CLI file. It should not be
required in normal deployments.

Current Easy hosts install the CLI at one of these default paths:

```text
# Docker / hosted containers
/app/team-orchestration/flowdown/runtime/cli/flowdown.mjs

# Bare-metal mai-style hosts
~/.openclaw/extensions/team-orchestration/flowdown/runtime/cli/flowdown.mjs
```

If `flowdown` is not on `PATH`, use the installed file through Node:

```bash
node /app/team-orchestration/flowdown/runtime/cli/flowdown.mjs doctor
node ~/.openclaw/extensions/team-orchestration/flowdown/runtime/cli/flowdown.mjs doctor
```

Do not mark the CLI unavailable until both `FLOWDOWN_CLI_PATH`, the default
host paths above, and `flowdown` on `PATH` have been checked.

JavaScript artifacts should use `FLOWDOWN_CLI_PATH` through the current Node
executable when it is set. If it is not set, call `flowdown` from PATH directly.
Do not run `node flowdown`.

```javascript
const cliPath = process.env.FLOWDOWN_CLI_PATH;
const child = cliPath
  ? spawn(process.execPath, [cliPath, command, ...args], options)
  : spawn("flowdown", [command, ...args], options);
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
- `FLOWDOWN_CAPABILITY_GRANT` (optional local bridge token)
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

Generated code must not persist runtime tokens, gateway credentials, or secrets.

## Runtime Input Contract

Compiled flow artifacts read their run input from `EASY_FLOW_INPUT_JSON`.

Manual starts may pass a caller-defined JSON object. Triggered starts use a
stable envelope:

```json
{
  "trigger": {
    "type": "event",
    "reason": "message_received",
    "id": "flow_trigger_..."
  },
  "payload": {
    "message": {
      "channel": "telegram",
      "chatId": "123456",
      "conversationId": "123456",
      "senderId": "sender-1",
      "messageId": "message-1",
      "messageType": "text",
      "text": "Hello"
    }
  }
}
```

For inbound conversation triggers, the business message is always
`input.payload.message`. This is the normalised contract for Telegram, Slack,
WhatsApp, email, webchat, and similar channels. Generated artifacts should use
that object for message text, sender checks, human/system origin checks, and
same-conversation reply targets.

For same-conversation replies, use a confirmed installed route. That may be a
runtime tool, an OpenClaw message command, a provider reply API, an installed
CLI, an SDK, or a direct client configured by bindings. Read the channel and
reply target from `input.payload.message` unless the confirmed route documents
another shape. Do not create a new Telegram, Slack, WhatsApp, or email client
inside the artifact when the system already has a configured deterministic
route.

Readable channel-message triggers must be specific enough to match safely.
They should name the channel or explicitly say all/any channel messages. For
example, "When a Telegram message arrives" can match Telegram messages; "When
a new customer is created" is an event trigger, but it is not a channel-message
trigger and must not match arbitrary inbound chat messages.

`input.trigger` is runtime metadata: which trigger fired and why. It is not the
message body. Do not read live channel message fields from the input root or
from `input.trigger`.

The common message fields are:

- `channel` -- normalised channel name, such as `telegram`, `slack`,
  `whatsapp`, `email`, or `webchat`
- `chatId` / `conversationId` -- where a same-conversation reply should go
- `senderId` -- who sent the message, when the channel provides it
- `messageId` -- provider message id, when available
- `messageType` -- normally `text`, otherwise a broad type such as `unknown`
- `text` -- normalised message text
- `raw` or provider metadata -- optional source details for advanced cases

The compiler should only read channel-specific OpenClaw docs when it needs
channel-specific behaviour, for example Slack thread replies, WhatsApp media,
Telegram topics, email headers, or direct channel tooling. The first choice for
normal Flowdown artifacts is the normalised Easy message shape above.

## Runtime CLI Commands

Use only these runtime command families unless the platform exposes a newer documented contract.

### `flowdown doctor`

Purpose: check that the Flowdown CLI is installed and, when requested, that the
runtime bridge is reachable.

Use:

```bash
flowdown doctor
flowdown doctor --runtime
```

`flowdown doctor` is local-only and should work even before a run starts.
`flowdown doctor --runtime` requires a runtime endpoint plus grant/token and
probes `flow.runtime.doctor`.

### `flowdown commands`

Purpose: print the installed CLI command catalogue without contacting the
runtime.

### `flowdown bindings check`

Purpose: validate a bindings file against `binding-requirements.json`.

Use:

```bash
flowdown bindings check --requirements-file binding-requirements.json --bindings-file bindings.json
```

Production compile/acceptance should not continue when this reports missing
required bindings, unless the operator explicitly asked for a draft/demo build.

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

### `flowdown tool`

Purpose: call an Easy/platform tool from inside a run.

Discovery and probes:

```bash
flowdown tool list
flowdown tool describe <tool-name>
flowdown tool probe <tool-name>
flowdown tool probe <tool-name> --live
```

Calls:

```bash
flowdown tool <tool-name> --json JSON
flowdown tool <tool-name> --json-file FILE
flowdown tool <tool-name> --json-stdin
```

Use this when the operator has already configured a tool or channel and the artifact
needs to use it deterministically. Examples include:

- `operator_notify` to send through configured Telegram, Slack, email,
  WhatsApp, and in-app routes
- `operator_ask` to ask the operator and wait for a reply
- a channel send/reply tool when `flowdown tool list` and
  `flowdown tool describe` confirm one is installed
- workspace/file tools exposed to Flowdown
- vault/secret tools exposed to Flowdown
- custom tools exposed to Flowdown

The tool name and input schema must be present in the build's `toolPlan`.
Generated artifacts must not assume the full operator chat tool list is
available.

The compiler must use `list`, `describe`, and safe `probe` results during
preflight instead of guessing tool names or request shapes. `probe` is a dry-run
by default; `probe --live` may create an external notification or ask and needs
operator/test-plan permission.

Current built-in runtime tools may vary by deployment. Always check with
`flowdown tool list` before generating code. Common built-ins include:

- `operator_notify`
- `operator_ask`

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

If the only available bridge is the OpenClaw CLI, call methods directly with:

```bash
openclaw gateway call <method> --params '<json-object>' --json --timeout <milliseconds>
```

Do not search repository source or OpenClaw docs to discover these method names before using them. This skill is the contract.

### Compile and Builds

- `flow.build`
- `flow.builds.get`
- `flow.builds.list`

There is no direct compile gateway family. Compile/recompile belongs to the managed job workflow in `flowdown-compile`. `flow.build` is the acceptance/registration method used after validation passes; it is not a shortcut for the compiler to build or self-accept its own output.

The default compiler target agent is `flowdown-compiler`. It is a dedicated compiler worker whose force-loaded router is `nano-flow-compiler`. Do not use `general`, `main`, or a normal job worker for compilation unless the operator is explicitly testing an alternative compiler. The coordinator must delegate the build stage to `flowdown-compiler`, then run validation as a separate task before acceptance.

Accept only after the build report, manifest, source gaps, assumptions, runtime calls, result contract, and second sweep are acceptable.

The build acceptance method is a hard gate. It checks the compile report before
saving the build, including empty gaps, `runtimeCalls`,
`runtimeCommandContracts`, non-destructive test mode, and an
`acceptanceSmokeInput`. It starts the artifact once in non-destructive smoke
mode, blocks real operator/channel sends through runtime tools during that
smoke, and registers compiled trigger subscriptions for the accepted build.
If the response includes registered trigger subscriptions, do not create a
manual trigger-registration follow-up for those subscriptions.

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

Accepted builds can also register compiled trigger subscriptions directly from
their compile report. Use `flowdown.triggers.reregisterFlow` when a flow source
or accepted build needs its subscriptions refreshed manually, but do not use it
as a substitute for normal acceptance registration.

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
5. Let the coordinator delegate build, then one combined validate/accept/deliver task inside that job.
6. Accept only after report checks pass, the platform smoke succeeds, and compiled triggers are registered or explicitly reported as absent/draft/disabled.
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

If generated artifact code needs a runtime action that has no named CLI command, use `flowdown rpc` only for a documented runtime method.

## Do Not

- Do not include local repository paths in operator-facing or portable skill instructions.
- Do not invent CLI commands or flags.
- Do not use the runtime CLI as if it were the full management CLI.
- Do not expose or persist runtime tokens, provider tokens, or gateway credentials.
- Do not use provider runtime tokens for flow-run methods.
- Do not use flow-run tokens for provider methods.
- Do not activate providers because a dry-run succeeded; approval is separate.
- Do not fall back to the removed Flowdown interpreter.
