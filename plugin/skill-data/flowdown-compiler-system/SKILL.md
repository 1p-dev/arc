---
name: flowdown-compiler-system
description: Shared Flowdown compiler-system model for agents involved in compiling, validating, accepting, running, or debugging Flowdown builds. Describes the lifecycle, artifact boundaries, config/binding model, runtime surface, and separation of responsibilities.
color: slate
emoji: "🧱"
vibe: The shared mental model for Flowdown's compiler-runtime boundary.
metadata:
  openclaw:
    emoji: "🧱"
disable-model-invocation: true
---

# Flowdown Compiler System

Flowdown source is readable business process text. It is not the executable program.

Lifecycle:

1. author readable `FLOW.md`
2. lint source
3. start a managed compile job
4. coordinator plans a build task and one combined validate/accept/deliver task
5. compiler agent creates a maintainable mini-app
6. validator independently checks the generated output
7. the same validation task accepts/registers only after `PASS`, then reports the result
8. runtime starts accepted builds on demand or from approved triggers/providers

Each compile attempt should have a fresh job, coordinator session, validation
trail, and operator-visible result. Compile jobs must not be reused across
flows. A job workspace or plan that contains another flow's compile history is
contaminated and should be stopped rather than reused.

Compile job titles and slugs must identify the target flow and the specific
compile attempt. A generic title such as "Compile Flowdown Flow" is invalid:
the job system derives duplicate slugs from titles when no explicit slug is
supplied. Flowdown compile jobs should be created with a flow-specific title and
an explicit unique slug for that attempt, for example using the flow slug plus a
timestamp or short random suffix.

## Boundaries

- `FLOW.md` says what the business process does.
- Generated source code says how it runs.
- Bindings connect business phrases to concrete systems.
- Config changes tunable behaviour without recompilation.
- The runtime owns run records, logs, events, stop requests, operator prompts, agent calls, final results, and trigger starts.
- The mini-app owns deterministic mechanics and its own durable app state.
- Existing Easy capabilities configured by the operator, such as operator
  notifications, Telegram, Slack, email, workspace files, vault, and providers,
  should be reused through the Flowdown runtime when available.
- Gateway management methods are for agents, coordinators, UI, and tests. A normal compiled artifact uses run-scoped runtime CLI/SDK/RPC only.

## Reasoning/Execution Boundary

Flowdown is the interface between two different worlds:

- LLM reasoning: resolving ambiguity, discovering available tools, choosing an
  implementation path, confirming bindings, checking credentials, probing tool
  contracts, designing tests, and generating the mini-app.
- CPU execution: deterministic control flow, state, retries, IO, logging,
  events, test mode, and repeatable production runs.

Do LLM work before acceptance whenever it can reduce runtime uncertainty. The
compiler/coordinator should use skills, docs, local tools, safe probes, mocks,
provider samples, and small deterministic helper scripts to confirm what will
work before writing production code. Record the confirmed contracts in config,
compile reports, and `compilation-notes.md`.

The generated program is still allowed, and expected, to call:

- Easy runtime tools for operator messages, channel sends/replies, workspace
  files, provider handoff, vault-backed secrets, status, logs, events, and
  results.
- LLM/agent reasoning through `flowdown call-agent` when the source process
  needs judgement, drafting, classification, interpretation, review, or other
  language-model work.

The generated program should not use an LLM to perform deterministic IO that a
tool, provider payload, SDK, CLI, or direct API client can perform. It should
call the confirmed tool directly through the runtime bridge or configured
client, handle failures explicitly, and emit Flowdown events as it moves
through the business steps.

Plain-English trigger intent must become a structured trigger contract during
compilation. The runtime should route by that accepted contract, not keep
reinterpreting prose on every event. For example, "wait for Telegram messages"
should compile into a subscription for channel-message events from Telegram.
The generated program then receives those events and performs any business
filtering that belongs to the flow.

## Installed Runtime Documentation

Compiler agents must use installed public contracts, not private repository
paths or guessed host internals. Load these by skill name before designing a
build:

- `flowdown-tools` for the runtime CLI, SDK, tool bridge, providers, triggers,
  and management methods.
- `easy-system` as the existing platform map. From there, load the relevant
  child skill for the capability you need, such as `communication`,
  `easy-flows`, `easy-gateway`, `easy-workspaces`, `user-prompt`, or
  `google-workspace`.
- `communication` when the flow reaches or asks the operator.
- `trigger-setup` when the flow starts from inbound events, cron, webhooks, or
  providers.
- `provider-builder` when a provider must be created or changed.

The base prompt already gives an `OpenClaw docs` path. That path is for
OpenClaw documentation: CLI commands, channel docs, plugin SDK docs, gateway
behaviour, and other OpenClaw-level contracts.

When the generated program needs to rely on OpenClaw behaviour, read the
relevant docs from that prompted location before writing code. Useful docs
commonly include:

- `cli/message.md` for message CLI shape and limitations
- `channels/index.md` and `channels/<channel>.md` for Telegram, Slack,
  WhatsApp, email, and other channel behaviour
- `cli/plugins.md`, `tools/plugin.md`, and `tools/skills.md` for plugin and
  skill tooling
- `plugins/building-plugins.md` and `plugins/sdk-provider-plugins.md` for
  provider/plugin contracts when a custom provider or plugin is genuinely
  needed

Use these docs to confirm what OpenClaw can already do and how it expects calls
to be shaped. Do not guess a CLI command, channel reply shape, provider event
shape, or plugin SDK method when the docs can answer it.

Easy platform documentation is the skills layer. Use `skills_load` and
`skills_search`, not the OpenClaw docs path, to understand Easy features,
Flowdown, jobs, communication, workspaces, providers, prompts, and tool
routing. Do not refer to `planning/`, local repo source, or machine-only notes
as compiler contracts.

Use the existing Easy skills as the capability catalogue. Do not create a new
tool or adapter until you have checked the platform route first. For example,
operator messages should go through `communication` / operator-channel tooling;
Google Workspace work should go through `google-workspace` and its child
skills; Flowdown runs, triggers, providers, and runtime calls should go through
`flowdown-tools`.

## Operator Language

Anything the operator sees should be plain business language first. Technical
terms are allowed in internal reports and evidence, but they should not be the
headline, question, or main explanation shown to a non-technical operator.

Translate implementation terms before speaking to the operator:

- binding slot -> needed setup choice
- config key -> setting
- provider id -> connected source
- payload -> information received
- runtime tool -> existing Easy capability
- artifact -> runnable version
- validation -> test and review
- acceptance -> made ready to run

Good operator wording:

- "Which inbox should this process check?"
- "The build needs the Zendesk account this process should use."
- "The notification route was found and tested."
- "The runnable version is ready to use."

Bad operator wording:

- "Missing `supportInbox.value`."
- "Provider payload does not satisfy schema."
- "Runtime grant lacks `flow.runtime.tools.call`."
- "Artifact acceptance failed."

If technical detail is useful, place it under a separate "Technical detail"
section after the simple explanation.

## Mini-App Expectations

Generated artifacts should be real software:

- source files future compilers can inspect and patch
- JSON config and schema
- binding requirements
- structured trigger subscriptions for every non-manual trigger
- mini tests
- compile report
- build manifest
- source-adjacent `compilation-notes.md` for future recompiles
- explicit error handling
- continuous Flowdown logging
- debug mode
- non-destructive test mode that exercises the control-flow backbone and
  `IF`/`ELSE` structure with mock inputs
- app-owned SQLite or equivalent durable store when cross-run state is needed

LLMs are for judgement: classification, drafting, interpretation, summarisation, review, reasoning. They are not adapters for email, Telegram, files, databases, HTTP APIs, or provider payloads.

Default raw judgement agent: `passthrough`.

## Runtime Input Shape

Compiled artifacts receive runtime input from `EASY_FLOW_INPUT_JSON` as:

```json
{
  "trigger": { "type": "event", "reason": "message_received" },
  "payload": { "message": {} }
}
```

The exact payload depends on how the run starts. Inbound conversation triggers,
including Telegram, Slack, WhatsApp, email, webchat, and similar channels, use
`payload.message` as the business message. That object should carry fields such
as `channel`, `chatId` or `conversationId`, `senderId`, `messageId`,
`messageType`, `text`, and provider metadata.

The generated program must read inbound message content and reply handles from
`input.payload.message`. `input.trigger` is runtime metadata: why the program
started, which trigger fired, and what declaration matched. It is not the
business message body. Do not rely on channel message fields at the input root
unless the flow is explicitly a manual run with that documented shape.

Accepted builds should carry structured trigger subscriptions produced by the
compiler. Channel-message trigger wording in `FLOW.md` is source intent; it is
not the runtime routing contract. A broad business event such as "when a new
customer is created" must not fire from arbitrary chat traffic unless a
provider or compiled trigger contract explicitly maps that business event to
that source.

Channel-message flows have two separate system layers:

- the runtime bridge feeds real platform message events into Flowdown triggers
- the compiled mini-app handles the normalised `payload.message`

Compiler validation should check both layers when possible. A dry or manual
`flowdown.dispatch_channel_event` check proves the Flowdown event shape and
artifact mapping. A real channel message, or explicit evidence that the
deployed message bridge is active, proves live trigger delivery.

## Setup-Time Versus Run-Time Work

The compiler should deliberately move stable setup work out of the generated
program where sensible. The mini-app should not rediscover tools, install
dependencies, infer credentials, or work out static API shapes on every run.

The coordinator/compiler should do as much as possible before acceptance:

- install or declare app-local dependencies
- check host CLIs/packages and versions
- verify auth/config with safe probes
- resolve vault secrets or secret references into local flow bindings/config
- confirm runtime tool schemas and provider samples
- generate config, schema, prompt templates, SQL schema, and known contracts
- create small deterministic setup helpers or probes when code can discover,
  validate, transform, or test the needed setup more reliably than an LLM
- run smoke tests, mocks, and approved live probes

The compiler should normally choose installable tools, app-local packages, SDKs,
or existing host CLIs ahead of time instead of leaving the generated mini-app to
invent an integration during each run. If a simple code helper can do a narrow
mechanical setup job, such as validating a config file, checking CLI auth,
sampling a provider payload, probing a database migration, or confirming an API
shape, use that helper and record the evidence. Use an LLM only for judgement,
interpretation, or design choices that code cannot answer directly.

The generated program should then load the prepared config/bindings/contracts,
validate that required pieces still exist, and do the live business work. It
must still handle runtime failures, expired credentials, changed tools, service
outages, and unexpected data safely.

Compile reports and notes must include the setup/runtime split so future
recompiles know what was prepared once and what the program checks each run.
They must also include the structured trigger subscriptions produced from the
source trigger intent, so the runtime can route accepted events without
guessing from prose.

## Tool Planning

Before writing code, the compiler must build a `toolPlan` for every external
system or Easy platform action the artifact needs. This is not a sandbox model.
It is the compiler's practical map of which existing tool, provider payload,
local API, runtime command, or agent call the program will use.

The `toolPlan` is not enough by itself. Before the compiler writes the artifact,
it must perform an integration contract preflight for each planned call. The
preflight proves the exact call shape the program will use:

- command, runtime method, tool name, provider event type, direct API endpoint,
  or SDK function
- JSON request shape and important fields
- JSON response shape, success markers, and failure markers
- config keys, binding slots, and `secretRef` values needed to make the call
- whether the call can be smoke-tested now, mocked only, or is blocked
- evidence path or transcript for the probe, mock, or blocker

Use the local Flowdown CLI for this where possible:

- `flowdown doctor`
- `flowdown commands`
- `flowdown bindings check`
- `flowdown tool list`
- `flowdown tool describe <tool-name>`
- `flowdown tool probe <tool-name>`

The compiler may use `flowdown tool probe <tool-name> --live` only when the
operator or test plan has allowed a live external probe. Otherwise probes must
remain dry-run contract checks.

If the runtime bridge, configured tool, provider payload, credential, or direct
API contract cannot be confirmed, the compiler must mark it as a missing
integration and stop production acceptance. Do not write artifact code that
guesses an undocumented tool input, sends deterministic work through an agent,
or assumes a bridge exists because the source flow needs it.

Use these categories:

- provider payload: business data delivered to the run by an approved provider
- Easy platform tool: an operator-configured channel, workspace/file
  service, vault-backed credential, provider, or custom tool exposed to Flowdown
  through `flowdown tool`
- installed host CLI/tool: a normal command-line tool already present on the
  machine, such as Google Workspace tooling, Zendesk tooling, `gh`, `gcloud`,
  `aws`, or another operator-installed CLI
- app-local package: a package dependency owned by the generated mini-app and
  installed/tested as part of the build output
- direct integration: configured API/client/SDK, used only when no existing Easy
  tool covers the need
- runtime command: logs, status, progress, events, heartbeats, agent calls, and
  final result capture through the `flowdown` CLI/SDK
- runtime RPC: a documented runtime method used when no named CLI command exists
- agent call: judgement only
- missing tool/integration: a binding, runtime bridge, or platform surface that
  must be added before production acceptance

If the best implementation path is a normal CLI or package, the compiler should
use its own knowledge to pick the right tool, but it must still prove the host
contract before writing production code: installed command/package, version,
auth/config source, safe probe, install/setup command if it had to add the
dependency, and any credentials or secret references required. Prefer app-local
dependencies over hidden global installs. Global installs, account logins, OAuth
flows, and OS-level package changes must be explicit setup steps or operator
approved actions.

If the source says to notify the operator, the artifact should normally use the
operator-channel tool that already knows the operator's configured Telegram,
Slack, email, and in-app routes. It needs a binding for the business
destination, urgency, and message policy, not new Telegram connection code. It
should call the runtime tool bridge, for example `flowdown tool
operator_notify`, when that bridge exists.

If the source says to reply to the same Telegram, Slack, WhatsApp, Discord,
Signal, iMessage, or Line conversation that triggered the run, the artifact
should use the existing installed channel route that preflight proves works.
That route may be a documented Flowdown tool, OpenClaw message command,
provider reply API, installed CLI, SDK, or direct client configured by
bindings. Read the reply target from `input.payload.message` unless the
confirmed contract says otherwise. Do not write a fresh
Telegram/Slack/WhatsApp client, and do not ask an agent to send the message,
when the system already has a deterministic route.

The artifact must not ask an agent to send a message unless the source
separately requires agent judgement about the message content.

Compile reports must include the `toolPlan` so validation can reject builds
that use LLMs as tool or gateway adapters.

## Runtime Command Contracts

Flowdown CLI commands are ordinary tool contracts. The compiler must prove the
exact command and argument shape it generates before production acceptance.
Mocked `TEST_MODE` calls are useful for branch coverage, but they do not prove
that the real installed CLI will accept the generated arguments.

Before writing or accepting a generated Flowdown CLI wrapper, check the
installed/public contract through `flowdown commands`, `flowdown doctor`,
`flowdown tool describe`, `flowdown-tools`, or a safe real invocation. Do not
copy flags from a different command. For example, `flowdown tool` uses
`--json`, but `flowdown event` uses `--payload-json` or `--payload-file`.

Record the command family, exact argv shape, checked source, and evidence in
`compile-report.json` and the source-adjacent `compilation-notes.md`. Future
compiles may reuse that contract only when the source need, tool version, and
runtime contract still match.

Production build acceptance enforces this mechanically. A build with missing
`runtimeCommandContracts`, invalid command flags, non-empty
`bindingGaps`/`sourceGaps`/`unresolvedAssumptions`, missing
`testMode.nonDestructive`, or missing `testMode.acceptanceSmokeInput` must be
rejected before it is saved as the accepted build. The platform then starts the
artifact once in non-destructive smoke mode and blocks operator/channel runtime
tool sends during that smoke. If the smoke fails, the build is not accepted.

## Compilation Notes

Each flow should have a persistent Markdown notes file beside its source:

```text
flows/<flow-name>/compilation-notes.md
```

The notes are for future compiler sessions. They reduce recompile cost by
preserving implementation decisions, accepted architecture, binding choices,
tool paths, confirmed integration contracts, test strategy, known edge cases,
and validation findings.

For integrations, the notes should preserve the exact contract discovered during
the last compile:

- tool/runtime/API name
- request shape
- response shape
- config keys and binding slots
- `secretRef` names only, never raw secrets
- probe or mock-test evidence
- date checked and any relevant version/source hash

On the next compile, the compiler may reuse a prior confirmed contract when the
source need, binding slot, tool name, and config shape still match. It should
still do a cheap compatibility check when possible. If the notes are stale,
conflict with the current `FLOW.md`, or describe a bridge that is no longer
available, the compiler must refresh the contract before writing code.

The coordinator preflight should look for this file before spawning the
compiler. The compiler must read it when present and update it after generating
or changing an artifact. Validation must check that the notes match the current
build output. Acceptance should record the accepted build id and source hash in
the notes after a build is accepted.

The notes are not a substitute for `FLOW.md`, `bindings.json`,
`compile-report.json`, or `build-manifest.json`. They must not contain secrets,
raw tokens, private customer payloads, or stale instructions that override the
source flow. If notes conflict with `FLOW.md`, the source flow wins and the
conflict must be reported.

Only same-flow notes and same-flow accepted build context are reusable compile
context. Do not use sibling flows' build outputs, compile reports, tests,
manifests, or generated artifacts as templates or evidence unless the operator
explicitly asks for a cross-flow reference.

## Bindings

Business phrases such as "support inbox", "approved guidance", "Telegram summary", or "review log" become binding slots. Concrete values live outside `FLOW.md`, normally in `flows/<flow-name>/bindings.json` or runtime binding input.

Bindings should be resolved before they are asked for. The compiler/coordinator
must first inspect existing local context: prior `bindings.json`, provider
configs, accepted build config, saved credentials, previous
`compilation-notes.md`, the job brief, and the operator's earlier instructions.
Do not make the operator re-enter values the system can already infer.

Binding values are strict JSON by default. Properties intended as LLM/agent prompt text must use a property-name prefix:

```json
{
  "maxEmailsPerRun": 50,
  "allowAutomaticReplies": false,
  "llm:summaryPrompt": "Write a concise operator summary."
}
```

Missing required production bindings block acceptance. The operator-chat agent
collects missing values through typed `user_prompt` fields in the originating
main chat, not loose chat and not a notification inbox form. A coordinator or
compiler that discovers a gap inside a job reports the gap back to the source
chat and waits for a rerun/resume with completed bindings.

Binding readiness is primarily a pre-job responsibility. Before creating or
rerunning a managed compile job, the operator-chat agent must scan the source
flow for operational dependencies, resolve what it can from local context, and
ask missing production binding questions with `user_prompt`. Coordinator or
compiler-stage binding questions should be rare and limited to gaps that only
become visible during deeper integration contract preflight.

When asking for missing bindings, ask as a human business question in the
originating main chat. Do not expose internal JSON keys as the prompt, do not
use generic labels like `value`, and do not show raw secret values. Use secret
fields for API keys/tokens. Once the operator supplies or
confirms a credential, the local flow config/bindings may contain the raw value
or a secret reference needed to run on this machine. Do not copy that raw secret
into generated defaults, chat, reports, logs, compile notes, validation output,
or any operator-visible status text.

## Separation Of Duties

- `flowdown-compile` starts or reruns the managed job from the operator chat.
- `flowdown-compile-coordinator` plans and coordinates the compile run.
- `nano-flow-compiler` is force-loaded only on the dedicated compiler agent and routes that agent to the correct compile-stage skill.
- `flowdown-compiler` builds the artifact and evidence.
- `flowdown-compiler-validation` verifies the generated output.
- `flowdown-build-acceptance` performs the mechanical acceptance step after validation `PASS`.
- Validation, acceptance, and acceptance reporting should normally be one
  combined task after build. Keep that combined task separate from the build
  task. The coordinator or originating main chat owns the final operator-facing
  delivery.

The same task must not both create and accept the build.
